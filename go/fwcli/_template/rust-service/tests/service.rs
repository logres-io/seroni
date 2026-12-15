//! Contract, HTTP, UI, authorization, platform and OpenAPI tests for Sample Title (`sample-app`).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use http::{HeaderValue, Method};
use jiff::Timestamp;
use serde_json::{Value, json};
use seroni_admin::{AdminRegistry, AdminRuntime, register_config_section};
use seroni_core::config::Environment;
use seroni_core::health::Health;
use seroni_core::{
    AppBuilder, AppName, ApplicationCode, Boot, ClientId, Clock, Context, FixedClock, Ids,
    Permission, PrincipalId, ServiceError,
};
use seroni_http::{DispatcherConfig, Request, Router, TestClient};
use seroni_logres::{
    CatalogConfig, Category, JobTargetConfig, Outcome, PlatformClient, PlatformConfig, SyncMode,
    TestDelivery, deliver_to, sync,
};
use seroni_usecase::{DomainEvent, ErrorKind, Events, UseCase};

use sample_app::app::{
    APPLICATION_CODE, RECEIVERS_PATH, build, build_views, declare, definitions, openapi_json,
    permission_mapper,
};
use sample_app::sample_items as domain;

fn build_test_client() -> TestClient {
    let app_code = ApplicationCode::try_from(APPLICATION_CODE).unwrap();
    let health = Arc::new(Health::new(Duration::from_secs(2), Vec::new(), Vec::new()));
    let runtime = AdminRuntime {
        application: app_code,
        framework: Some("flowcatalyst-rust".to_owned()),
        environment: "test".to_owned(),
        started_at: Timestamp::UNIX_EPOCH,
        health: Arc::clone(&health),
    };
    let admin = AdminRegistry::new(runtime, false);
    register_config_section(&admin, Arc::new(Vec::new()), true);
    admin.section(domain::admin_section(None));

    let views = build_views(true).unwrap();

    let mut router = Router::new();
    router.openapi_info(APPLICATION_CODE, "1");
    router.context_resolver(Arc::new(|req: &mut Request| {
        let auth_hdr = req
            .headers
            .get("x-test-perms")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        Box::pin(async move {
            let Some(raw_perms) = auth_hdr else {
                return Err(seroni_http::HttpError::unauthenticated("sign in required"));
            };
            let perms: Vec<Permission> = raw_perms
                .split(',')
                .filter(|s| !s.trim().is_empty())
                .map(|s| Permission::try_from(s.trim()).unwrap())
                .collect();
            Ok(Context::new(ClientId::new("acme").unwrap())
                .with_principal(PrincipalId::new("user-1").unwrap())
                .with_permissions(perms))
        })
    }));

    views.register_routes(&mut router);
    domain::mount_routes(&mut router, None, None, views);
    admin.mount(&mut router).unwrap();

    let dispatcher = router
        .build(DispatcherConfig {
            environment: "test".to_owned(),
            health: Some((*health).clone()),
            ..DispatcherConfig::default()
        })
        .unwrap();
    TestClient::new(dispatcher)
}

#[test]
fn committed_openapi_document_is_current() {
    let got = openapi_json().expect("emit OpenAPI document");
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("web/openapi.json");
    if std::env::var("OPENAPI_UPDATE").as_deref() == Ok("1") {
        fs::write(&path, &got).expect("write web/openapi.json");
        return;
    }
    let want = fs::read_to_string(&path).expect("read web/openapi.json");
    assert_eq!(
        got, want,
        "web/openapi.json is out of date; run `make openapi` to regenerate"
    );
}

#[test]
fn domain_validation_and_authorization_rules() {
    let blank_err = domain::SampleItemTitle::parse("   ").unwrap_err();
    assert_eq!(blank_err.kind(), ErrorKind::Validation);
    let too_long = "x".repeat(201);
    let long_err = domain::SampleItemTitle::parse(&too_long).unwrap_err();
    assert_eq!(long_err.kind(), ErrorKind::Validation);
    let title = domain::SampleItemTitle::parse("  First record  ").unwrap();
    assert_eq!(title.as_str(), "First record");

    let clock = Arc::new(FixedClock::at(Timestamp::UNIX_EPOCH));
    let ids = Ids::seeded(clock.clone(), 1);
    let id = ids.next();
    let item = domain::SampleItem::open(id, title, clock.now());
    assert!(item.is_open());
    assert_eq!(item.status, domain::SampleItemStatus::Open);

    let closed = item.close(clock.now());
    assert!(!closed.is_open());
    assert_eq!(closed.status, domain::SampleItemStatus::Closed);

    // Authorization checks: unauthenticated -> PRINCIPAL_REQUIRED, missing permission -> FORBIDDEN.
    let anonymous = Context::new(ClientId::new("acme").unwrap());
    let err = domain::authorize_manage(&anonymous).unwrap_err();
    assert_eq!(err.kind(), ErrorKind::Authorization);
    assert_eq!(err.code(), "PRINCIPAL_REQUIRED");

    let reader = Context::new(ClientId::new("acme").unwrap())
        .with_principal(PrincipalId::new("user-1").unwrap())
        .with_permissions(vec![Permission::try_from(domain::READ_PERMISSION).unwrap()]);
    let err = domain::authorize_manage(&reader).unwrap_err();
    assert_eq!(err.kind(), ErrorKind::Authorization);
    assert_eq!(err.code(), "FORBIDDEN");

    let editor = Context::new(ClientId::new("acme").unwrap())
        .with_principal(PrincipalId::new("user-1").unwrap())
        .with_permissions(vec![
            Permission::try_from(domain::MANAGE_PERMISSION).unwrap(),
        ]);
    assert!(domain::authorize_manage(&editor).is_ok());

    // UseCase trait types wire cleanly with the clock, ids and events factory.
    let events = Events::new(clock.clone(), ids.clone());
    let review = domain::Review {
        after: domain::REVIEW_AFTER,
        target: "http://localhost:18091/fc/dispatch/sample-items-review".to_owned(),
    };
    let cases = domain::SampleItemUseCases::new(ids, clock, events, review);
    assert_eq!(
        <domain::OpenSampleItemUseCase as UseCase>::NAME.as_str(),
        "open-sample-item"
    );
    assert_eq!(
        <domain::CloseSampleItemUseCase as UseCase>::NAME.as_str(),
        "close-sample-item"
    );
    assert_eq!(
        <domain::FlagSampleItemUseCase as UseCase>::NAME.as_str(),
        "flag-sample-item"
    );
    let _cmd = domain::OpenSampleItem::parse("Valid title").unwrap();
    let _ = cases;

    // Flagging marks a sample item and leaves it open.
    let flagged = item_for_flag().flag(Timestamp::UNIX_EPOCH);
    assert!(flagged.flagged);
    assert!(flagged.is_open());
}

fn item_for_flag() -> domain::SampleItem {
    let clock = Arc::new(FixedClock::at(Timestamp::UNIX_EPOCH));
    let ids = Ids::seeded(clock.clone(), 2);
    domain::SampleItem::open(
        ids.next(),
        domain::SampleItemTitle::parse("To review").unwrap(),
        clock.now(),
    )
}

/// What `sync` sends is declared in code and passes the catalog's checks: the three event types,
/// the two roles of the application's own and the `admin` role of the admin sections. A dry run
/// reports them and makes no request (the platform's address here answers nothing).
#[tokio::test]
async fn definitions_are_declared_and_a_dry_run_sync_reports_them() {
    let app_code = ApplicationCode::try_from(APPLICATION_CODE).unwrap();
    let sections = [domain::admin_section(None)];
    let catalog = definitions(&sections)
        .catalog(
            &app_code,
            &CatalogConfig {
                targets: JobTargetConfig {
                    subscription_target_base_url: Some("http://localhost:18091".to_owned()),
                    receivers_path: RECEIVERS_PATH.to_owned(),
                    receivers_enabled: true,
                    has_scheduled_job_handler: false,
                },
                admin_sections: &sections,
            },
        )
        .unwrap();

    let event_types: Vec<&str> = catalog
        .event_types()
        .iter()
        .map(|e| e.code.as_str())
        .collect();
    assert_eq!(
        event_types,
        [
            domain::SampleItemOpened::TYPE.as_str(),
            domain::SampleItemClosed::TYPE.as_str(),
            domain::SampleItemFlagged::TYPE.as_str(),
        ]
    );
    let roles: Vec<&str> = catalog.roles().iter().map(|r| r.name.as_str()).collect();
    assert_eq!(roles, ["viewer", "editor", "admin"]);
    // Every permission a role may be given is granted by one, and none through a wildcard.
    assert!(catalog.permissions_without_role().is_empty());
    assert!(
        catalog
            .roles()
            .iter()
            .all(|r| r.permissions.iter().all(|p| !p.contains('*')))
    );

    // The sign-in maps a person's platform roles to the same permissions.
    let mapper = permission_mapper(&catalog);
    let editor = seroni_auth::Principal {
        roles: vec![format!("{APPLICATION_CODE}:editor")],
        ..test_principal()
    };
    assert_eq!(
        mapper(&editor),
        [domain::MANAGE_PERMISSION, domain::READ_PERMISSION]
    );
    let admin = seroni_auth::Principal {
        roles: vec![format!("{APPLICATION_CODE}:admin")],
        ..test_principal()
    };
    assert!(mapper(&admin).contains(&domain::ADMIN_VIEW_PERMISSION.to_owned()));

    let clock: Arc<dyn Clock> = Arc::new(FixedClock::at(Timestamp::UNIX_EPOCH));
    let platform = PlatformClient::new(
        PlatformConfig {
            enabled: true,
            // Nothing listens here: a dry run that made a request would fail.
            base_url: "http://127.0.0.1:9".to_owned(),
            ..PlatformConfig::disabled(app_code)
        },
        clock,
    )
    .unwrap();
    let report = sync(&platform, &catalog, SyncMode::DryRun).await.unwrap();
    let events = report.of(Category::EventTypes).unwrap();
    assert_eq!(events.outcome, Outcome::WouldSync);
    assert_eq!(events.codes, event_types);
    let synced_roles = report.of(Category::Roles).unwrap();
    assert_eq!(synced_roles.outcome, Outcome::WouldSync);
    assert_eq!(synced_roles.codes, ["viewer", "editor", "admin"]);
}

#[tokio::test]
async fn http_health_auth_validation_admin_and_ui_routes() {
    let client = build_test_client();

    // Health endpoints are open.
    let live = client.get("/health/live").await;
    assert_eq!(live.status, 200);
    assert_eq!(live.json::<Value>().unwrap()["status"], "UP");

    let ready = client.get("/health/ready").await;
    assert_eq!(ready.status, 200);
    assert_eq!(ready.json::<Value>().unwrap()["status"], "UP");

    // UI-kit CSS asset is embedded and served.
    let css = client.get("/fw-ui/kit.css").await;
    assert_eq!(css.status, 200);

    // Unauthenticated API and UI routes answer 401.
    assert_eq!(client.get("/api/sample-items").await.status, 401);
    assert_eq!(client.get("/sample-items").await.status, 401);

    // Authenticated caller without permission answers 403.
    let mut no_perm = Request::new(Method::GET, "/api/sample-items");
    no_perm
        .headers
        .insert("x-test-perms", HeaderValue::from_static(""));
    assert_eq!(client.send(no_perm).await.status, 403);

    // Authenticated reader can list API and view server-rendered UI page.
    let mut list_req = Request::new(Method::GET, "/api/sample-items");
    list_req.headers.insert(
        "x-test-perms",
        HeaderValue::from_static(domain::READ_PERMISSION),
    );
    let list_resp = client.send(list_req).await;
    assert_eq!(list_resp.status, 200);
    assert_eq!(list_resp.json::<Value>().unwrap()["items"], json!([]));

    let mut ui_req = Request::new(Method::GET, "/sample-items");
    ui_req.headers.insert(
        "x-test-perms",
        HeaderValue::from_static(domain::READ_PERMISSION),
    );
    let ui_resp = client.send(ui_req).await;
    assert_eq!(ui_resp.status, 200);
    assert!(ui_resp.text().contains("Sample items"));
    assert!(ui_resp.headers.contains_key("content-security-policy"));

    // Blank title is rejected with 400 validation error.
    let mut bad_open = Request::new(Method::POST, "/api/sample-items");
    bad_open.headers.insert(
        "x-test-perms",
        HeaderValue::from_static(domain::MANAGE_PERMISSION),
    );
    bad_open
        .headers
        .insert("content-type", HeaderValue::from_static("application/json"));
    bad_open.body = br#"{"title":"   "}"#.as_slice().into();
    let bad_resp = client.send(bad_open).await;
    assert_eq!(bad_resp.status, 400);

    // Admin overview endpoint answers with counts for callers holding ADMIN_VIEW_PERMISSION.
    let mut admin_req = Request::new(Method::GET, "/api/admin/sample-items/overview");
    admin_req.headers.insert(
        "x-test-perms",
        HeaderValue::from_static(domain::ADMIN_VIEW_PERMISSION),
    );
    let admin_resp = client.send(admin_req).await;
    assert_eq!(admin_resp.status, 200);
    assert_eq!(
        admin_resp.json::<Value>().unwrap(),
        json!({ "open": 0, "closed": 0 })
    );
}

fn test_principal() -> seroni_auth::Principal {
    seroni_auth::Principal {
        id: "user-1".to_owned(),
        kind: seroni_core::PrincipalKind::User,
        name: String::new(),
        email: String::new(),
        tier: String::new(),
        home_client: String::new(),
        clients: Vec::new(),
        applications: Vec::new(),
        roles: Vec::new(),
        scopes: Vec::new(),
    }
}

/// The signing secret the test's deliveries are signed with, as the platform signs them.
const SIGNING_SECRET: &str = "test-only-signing-secret";

fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0_u32, |acc, (i, b)| acc | (u32::from(*b) << (16 - 8 * i)));
        for i in 0..=chunk.len() {
            out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

/// A stand-in for the platform's token endpoint. A delivery's handler runs as the application's
/// service principal, which the platform client reads from its own token; nothing else of the
/// platform is needed to deliver a job to this service.
async fn start_token_endpoint() -> String {
    let claims = base64url(br#"{"type":"SERVICE","sub":"svc_test"}"#);
    let token = format!("{}.{claims}.", base64url(br#"{"alg":"none"}"#));
    let body =
        json!({ "access_token": token, "token_type": "Bearer", "expires_in": 300 }).to_string();
    let router = axum::Router::new().route(
        "/oauth/token",
        axum::routing::post(move || {
            let body = body.clone();
            async move { ([(http::header::CONTENT_TYPE, "application/json")], body) }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    format!("http://{address}")
}

async fn outbox_count(db: &seroni_db::Db, kind: &str) -> i64 {
    let row: (i64,) = sqlx::query_as("SELECT count(*) FROM outbox_messages WHERE type = $1")
        .bind(kind)
        .fetch_one(db.pool())
        .await
        .unwrap();
    row.0
}

/// The whole write path against PostgreSQL (Docker, or `FW_TEST_DATABASE_URL`): the use cases
/// write their events, audit rows and the review timer to the outbox in their own transaction;
/// the timer, delivered to its named endpoint signed as the platform signs it, flags the
/// sample item once; a delivery for a closed sample item changes nothing.
#[tokio::test]
async fn postgres_end_to_end_use_cases_outbox_and_review_timer() {
    let db = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    let platform_url = start_token_endpoint().await;

    let mut app = AppBuilder::new(AppName::of(APPLICATION_CODE))
        .config_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/config"))
        .environment(Environment::from_pairs([
            ("APP_ENV", "test"),
            ("DATABASE_INSTANCES_MAIN_URL", db.jdbc_url.as_str()),
            ("DATABASE_INSTANCES_MAIN_USERNAME", db.username.as_str()),
            ("DATABASE_INSTANCES_MAIN_PASSWORD", db.password.as_str()),
            ("FLOWCATALYST_ENABLED", "true"),
            ("FLOWCATALYST_BASE_URL", platform_url.as_str()),
            ("FLOWCATALYST_CLIENT_ID", "test-client"),
            ("FLOWCATALYST_CLIENT_SECRET", "test-only-client-secret"),
            ("FLOWCATALYST_RECEIVERS_SIGNING_SECRET", SIGNING_SECRET),
        ]));
    let declared = declare(&mut app);
    let mut built_services = None;
    let mut built_clock = None;
    let _built = app
        .configure()
        .await
        .unwrap()
        .build(async |boot: &mut Boot| {
            built_clock = Some(boot.clock());
            built_services = Some(build(boot, &declared).await?);
            Ok(())
        })
        .await
        .unwrap();
    let services = built_services.unwrap();
    let clock = built_clock.unwrap();
    let client = TestClient::new(services.dispatcher.clone());

    let editor = Context::new(ClientId::new("acme").unwrap())
        .with_principal(PrincipalId::new("user-1").unwrap())
        .with_permissions(vec![
            Permission::try_from(domain::READ_PERMISSION).unwrap(),
            Permission::try_from(domain::MANAGE_PERMISSION).unwrap(),
        ]);

    // Open: the sample item, its event, its audit row and the review timer, in one transaction.
    let opened = services
        .use_cases
        .run(
            &services.sample_items.open,
            &editor,
            domain::OpenSampleItem::parse("First item").unwrap(),
        )
        .await
        .unwrap()
        .into_inner()
        .unwrap();
    assert_eq!(outbox_count(&services.db, "EVENT").await, 1);
    assert_eq!(outbox_count(&services.db, "AUDIT_LOG").await, 1);
    assert_eq!(outbox_count(&services.db, "DISPATCH_JOB").await, 1);

    // The timer as the use case wrote it: held until the review is due, to the review endpoint.
    let (timer,): (String,) =
        sqlx::query_as("SELECT payload FROM outbox_messages WHERE type = 'DISPATCH_JOB'")
            .fetch_one(services.db.pool())
            .await
            .unwrap();
    let job: Value = serde_json::from_str(&timer).unwrap();
    assert_eq!(job["code"], domain::REVIEW_JOB);
    assert_eq!(
        job["targetUrl"],
        services
            .receivers
            .dispatch_target(domain::REVIEW_ENDPOINT)
            .unwrap()
    );
    assert_eq!(
        job["scheduledFor"],
        seroni_core::instant_text(opened.review_at)
    );

    // A person may not flag a sample item: the use case admits only the service principal.
    let refused = services
        .use_cases
        .run(
            &services.sample_items.flag,
            &editor,
            domain::FlagSampleItem {
                id: opened.sample_item_id.clone(),
            },
        )
        .await
        .unwrap_err();
    assert_eq!(refused.kind(), ErrorKind::Authorization);

    // The platform delivers it. The handler flags the sample item, as the service principal.
    let delivery = TestDelivery::of_job(&timer).unwrap();
    let answer = deliver_to(
        &client,
        SIGNING_SECRET,
        clock.now(),
        domain::REVIEW_ENDPOINT,
        &delivery,
    )
    .await
    .unwrap();
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_eq!(answer.json::<Value>().unwrap(), json!({ "ack": true }));
    let flagged: (bool,) = sqlx::query_as("SELECT flagged FROM sample_items WHERE id = $1")
        .bind(opened.sample_item_id.as_str())
        .fetch_one(services.db.pool())
        .await
        .unwrap();
    assert!(flagged.0);
    assert_eq!(outbox_count(&services.db, "EVENT").await, 2);

    // Delivered again, it is acknowledged and nothing is written: the job was done already.
    let again = deliver_to(
        &client,
        SIGNING_SECRET,
        clock.now(),
        domain::REVIEW_ENDPOINT,
        &delivery,
    )
    .await
    .unwrap();
    assert_eq!(again.status, 200, "{}", again.text());
    assert_eq!(outbox_count(&services.db, "EVENT").await, 2);

    // A delivery that is not signed with the secret is refused.
    let forged = deliver_to(
        &client,
        "another-secret",
        clock.now(),
        domain::REVIEW_ENDPOINT,
        &delivery,
    )
    .await
    .unwrap();
    assert_eq!(forged.status, 401, "{}", forged.text());

    // Closing once commits an event; closing a second time is an idempotent NoChange.
    let closed = services
        .use_cases
        .run(
            &services.sample_items.close,
            &editor,
            domain::CloseSampleItem {
                id: opened.sample_item_id.clone(),
            },
        )
        .await
        .unwrap();
    assert!(closed.into_inner().is_some());

    let second_close = services
        .use_cases
        .run(
            &services.sample_items.close,
            &editor,
            domain::CloseSampleItem {
                id: opened.sample_item_id.clone(),
            },
        )
        .await
        .unwrap();
    assert!(second_close.into_inner().is_none());

    // A sample item closed before its review is due: the timer still arrives, and changes nothing.
    let second = services
        .use_cases
        .run(
            &services.sample_items.open,
            &editor,
            domain::OpenSampleItem::parse("Second item").unwrap(),
        )
        .await
        .unwrap()
        .into_inner()
        .unwrap();
    services
        .use_cases
        .run(
            &services.sample_items.close,
            &editor,
            domain::CloseSampleItem {
                id: second.sample_item_id.clone(),
            },
        )
        .await
        .unwrap();
    let events_before = outbox_count(&services.db, "EVENT").await;
    let (second_timer,): (String,) = sqlx::query_as(
        "SELECT payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND payload LIKE $1",
    )
    .bind(format!("%{}%", second.sample_item_id.as_str()))
    .fetch_one(services.db.pool())
    .await
    .unwrap();
    let late = deliver_to(
        &client,
        SIGNING_SECRET,
        clock.now(),
        domain::REVIEW_ENDPOINT,
        &TestDelivery::of_job(&second_timer).unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(late.status, 200, "{}", late.text());
    assert_eq!(outbox_count(&services.db, "EVENT").await, events_before);

    // Another client cannot see or close the record.
    let other_client = Context::new(ClientId::new("other").unwrap())
        .with_principal(PrincipalId::new("user-2").unwrap())
        .with_permissions(vec![
            Permission::try_from(domain::MANAGE_PERMISSION).unwrap(),
        ]);
    let err = services
        .use_cases
        .run(
            &services.sample_items.close,
            &other_client,
            domain::CloseSampleItem {
                id: opened.sample_item_id,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(err.kind(), ErrorKind::NotFound);

    // What `sync` would send, from the running service: the definitions passed the catalog.
    assert_eq!(services.catalog.event_types().len(), 3);
}
