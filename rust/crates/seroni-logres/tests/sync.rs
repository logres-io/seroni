//! Definition sync against a fake platform (flowcatalyst contract section 2): each category's
//! path and body, the order, the dry run, a failing category, the command's exit codes, and the
//! catalog's validation.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use std::collections::HashMap;
use std::process::ExitCode;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::State;
use axum::response::Response;
use http::{Request, StatusCode, header};
use serde_json::{Value, json};
use seroni_admin::AdminSection;
use seroni_core::config::{Environment, Present, SettingHandle};
use seroni_core::{
    AppBuilder, AppName, ApplicationCode, Boot, Built, Declarations, FixedClock, Module, ModuleId,
    PrincipalId, Problem, Secret,
};
use seroni_logres::{
    Catalog, CatalogConfig, Category, Definitions, DeliveryMode, DispatchPoolDef, FlagDef,
    FlagGovernance, FlagLifecycle, JobTargetConfig, MailTypeDef, MeterDef, Outcome, PlatformClient,
    PlatformConfig, ProcessDef, PushRuleDef, PushSyncDef, ResourceDef, RoleDef, ScheduledJobDef,
    SubscriptionDef, SyncCommand, SyncError, SyncMode, SyncOnBoot, register_sync_on_boot, settings,
    sync,
};
use tokio::net::TcpListener;

const OPENED: &str = "orders:sales:order:opened";
const CLOSED: &str = "orders:sales:order:closed";
const READ: &str = "orders:sales:order:read";
const MANAGE: &str = "orders:sales:order:manage";

/// (method, path, query, body) of one request.
type Call = (String, String, String, Value);

#[derive(Clone, Default)]
struct Fake {
    /// Path -> (status, answer). A path not listed answers 200 with an empty result.
    answers: Arc<Mutex<HashMap<String, (u16, Value)>>>,
    /// Every request, in arrival order.
    calls: Arc<Mutex<Vec<Call>>>,
}

impl Fake {
    fn answer(&self, path: &str, status: u16, body: Value) {
        self.answers
            .lock()
            .unwrap()
            .insert(path.to_owned(), (status, body));
    }

    fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }

    fn paths(&self) -> Vec<String> {
        self.calls().into_iter().map(|c| c.1).collect()
    }

    fn body_of(&self, path: &str) -> Value {
        self.calls()
            .into_iter()
            .find(|c| c.1 == path)
            .map(|c| c.3)
            .unwrap_or_else(|| panic!("no request to {path}"))
    }
}

async fn handle(State(fake): State<Fake>, req: Request<Body>) -> Response {
    let method = req.method().as_str().to_owned();
    let path = req.uri().path().to_owned();
    let query = req.uri().query().unwrap_or("").to_owned();
    let authorized = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        == Some("Bearer test-token");
    let bytes = to_bytes(req.into_body(), 1 << 20).await.unwrap();
    let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    fake.calls
        .lock()
        .unwrap()
        .push((method, path.clone(), query, body));
    let (status, answer) = if authorized {
        fake.answers.lock().unwrap().get(&path).cloned().unwrap_or((
            200,
            json!({"applicationCode": "orders", "created": 0, "updated": 0, "deleted": 0, "syncedCodes": []}),
        ))
    } else {
        (401, json!({"code": "UNAUTHORIZED", "message": "no token"}))
    };
    let mut resp = Response::new(Body::from(serde_json::to_vec(&answer).unwrap()));
    *resp.status_mut() = StatusCode::from_u16(status).unwrap();
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json"),
    );
    resp
}

async fn start_fake() -> (String, Fake) {
    let fake = Fake::default();
    let app = Router::new().fallback(handle).with_state(fake.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    (format!("http://{addr}"), fake)
}

fn app() -> ApplicationCode {
    ApplicationCode::try_from("orders").unwrap()
}

fn client(base_url: &str, enabled: bool) -> Arc<PlatformClient> {
    let clock = Arc::new(FixedClock::at("2026-12-07T09:00:00Z".parse().unwrap()));
    let cfg = PlatformConfig {
        enabled,
        base_url: base_url.to_owned(),
        application: app(),
        client_id: "orders-svc".to_owned(),
        client_secret: None,
        static_token: Some(Secret::new("test-token".to_owned())),
        static_service_principal: Some(PrincipalId::try_from("prn_0SVC").unwrap()),
        timeout: Duration::from_secs(2),
    };
    Arc::new(PlatformClient::new(cfg, clock).unwrap())
}

fn targets() -> JobTargetConfig {
    JobTargetConfig {
        subscription_target_base_url: Some("https://orders.example.com/".to_owned()),
        receivers_path: "/fc".to_owned(),
        receivers_enabled: true,
        has_scheduled_job_handler: true,
    }
}

/// One definition of every category.
fn full_definitions() -> Definitions {
    let mut defs = Definitions::new();
    defs.module("orders")
        .event_type(OPENED, "Order opened", "An order was opened.")
        .event_type(CLOSED, "Order closed", "")
        .permission(READ, "Read orders.")
        .permission(MANAGE, "Open and close orders.")
        .connection("erp", "ERP")
        .dispatch_pool(
            DispatchPoolDef::new("orders-pool", "Orders")
                .with_concurrency(4)
                .with_rate_limit(120),
        )
        .subscription(
            SubscriptionDef::new(
                "order-reviews",
                "Order reviews",
                "/fc/dispatch/reviews",
                [OPENED, CLOSED],
            )
            .in_pool("orders-pool")
            .via_connection("erp")
            .with_mode(DeliveryMode::BlockOnError)
            .with_max_retries(5)
            .with_timeout_seconds(30),
        )
        .process(ProcessDef {
            code: "orders:sales:fulfilment".to_owned(),
            name: "Fulfilment".to_owned(),
            description: String::new(),
            body: "graph TD; a-->b".to_owned(),
            diagram_type: String::new(),
            tags: vec!["sales".to_owned()],
        })
        .scheduled_job(
            ScheduledJobDef::new("nightly-close", "Nightly close", "0 0 2 * * *")
                .in_zone("Africa/Johannesburg")
                .with_payload(json!({"dryRun": false}))
                .tracking(true),
        )
        .docs("overview", "# Orders\n\nWhat the service does.");
    defs.module("roles")
        .role(RoleDef::new("orders:viewer", [READ]).with_display_name("Viewer"))
        .role(
            RoleDef::new("editor", [READ, MANAGE])
                .with_display_name("Editor")
                .with_description("Opens and closes orders.")
                .with_client_managed(),
        );
    defs
}

fn catalog(defs: &Definitions) -> Catalog {
    defs.catalog(
        &app(),
        &CatalogConfig {
            targets: targets(),
            admin_sections: &[],
        },
    )
    .unwrap()
}

fn problems(defs: &Definitions, config: &CatalogConfig<'_>) -> Vec<String> {
    defs.catalog(&app(), config)
        .unwrap_err()
        .iter()
        .map(|p: &Problem| {
            format!(
                "{}: {}: {}",
                p.module().unwrap_or(""),
                p.key().unwrap_or(""),
                p.message()
            )
        })
        .collect()
}

fn sync_path(resource: &str) -> String {
    format!("/api/applications/orders/{resource}/sync")
}

#[tokio::test]
async fn apply_sends_one_request_per_category_in_order_with_the_sdk_bodies() {
    let (base, fake) = start_fake().await;
    fake.answer(
        &sync_path("roles"),
        200,
        json!({"applicationCode": "orders", "created": 2, "updated": 0, "deleted": 0, "syncedCodes": ["viewer", "editor"]}),
    );
    fake.answer(
        &sync_path("scheduled-jobs"),
        200,
        json!({"applicationCode": "orders", "created": ["nightly-close"], "updated": [], "archived": []}),
    );
    let report = sync(
        &client(&base, true),
        &catalog(&full_definitions()),
        SyncMode::Apply,
    )
    .await
    .unwrap();

    assert_eq!(
        fake.paths(),
        [
            "roles",
            "event-types",
            "connections",
            "dispatch-pools",
            "subscriptions",
            "processes",
            "scheduled-jobs",
            "docs"
        ]
        .map(sync_path)
    );
    for call in fake.calls() {
        assert_eq!(call.0, "POST");
        assert_eq!(
            call.2, "",
            "the framework never asks to remove what is not listed"
        );
    }

    // clientManaged only for the marked role; the name without the application's prefix
    assert_eq!(
        fake.body_of(&sync_path("roles")),
        json!({"roles": [
            {"name": "viewer", "displayName": "Viewer", "permissions": [READ]},
            {"name": "editor", "displayName": "Editor", "description": "Opens and closes orders.",
             "permissions": [READ, MANAGE], "clientManaged": true}
        ]})
    );
    assert_eq!(
        fake.body_of(&sync_path("event-types")),
        json!({"eventTypes": [
            {"code": OPENED, "name": "Order opened", "description": "An order was opened."},
            {"code": CLOSED, "name": "Order closed"}
        ]})
    );
    assert_eq!(
        fake.body_of(&sync_path("connections")),
        json!({"connections": [{"code": "erp", "name": "ERP"}]})
    );
    assert_eq!(
        fake.body_of(&sync_path("dispatch-pools")),
        json!({"pools": [{"code": "orders-pool", "name": "Orders", "concurrency": 4, "rateLimit": 120}]})
    );
    // the path target is resolved against the base, without a doubled slash
    assert_eq!(
        fake.body_of(&sync_path("subscriptions")),
        json!({"subscriptions": [{
            "code": "order-reviews", "name": "Order reviews",
            "target": "https://orders.example.com/fc/dispatch/reviews",
            "connectionCode": "erp",
            "eventTypes": [{"eventTypeCode": OPENED}, {"eventTypeCode": CLOSED}],
            "dispatchPoolCode": "orders-pool", "mode": "BLOCK_ON_ERROR",
            "maxRetries": 5, "timeoutSeconds": 30
        }]})
    );
    assert_eq!(
        fake.body_of(&sync_path("processes")),
        json!({"processes": [{"code": "orders:sales:fulfilment", "name": "Fulfilment",
            "body": "graph TD; a-->b", "tags": ["sales"]}]})
    );
    // a job that names no target goes to the service's own scheduled-job receiver
    assert_eq!(
        fake.body_of(&sync_path("scheduled-jobs")),
        json!({"jobs": [{
            "code": "nightly-close", "name": "Nightly close", "crons": ["0 0 2 * * *"],
            "timezone": "Africa/Johannesburg", "payload": {"dryRun": false},
            "tracksCompletion": true,
            "targetUrl": "https://orders.example.com/fc/scheduled-jobs"
        }]})
    );
    assert_eq!(
        fake.body_of(&sync_path("docs")),
        json!({"docs": [{"slug": "overview", "content": "# Orders\n\nWhat the service does."}]})
    );

    assert_eq!(report.mode, SyncMode::Apply);
    assert!(!report.has_failures());
    assert_eq!(
        report
            .categories
            .iter()
            .map(|c| c.category)
            .collect::<Vec<_>>(),
        Category::ALL
    );
    let roles = report.of(Category::Roles).unwrap();
    assert_eq!(
        (roles.outcome, roles.sent, roles.created),
        (Outcome::Synced, 2, 2)
    );
    assert_eq!(roles.codes, ["viewer", "editor"]);
    assert_eq!(
        roles.describe(),
        "ROLES           SYNCED     sent=2 created=2 updated=0 deleted=0"
    );
    let jobs = report.of(Category::ScheduledJobs).unwrap();
    assert_eq!((jobs.created, jobs.updated, jobs.deleted), (1, 0, 0));
    assert_eq!(jobs.codes, ["nightly-close"]);
    for extra in [
        Category::MailTypes,
        Category::Push,
        Category::Flags,
        Category::Meters,
        Category::Resources,
    ] {
        assert_eq!(report.of(extra).unwrap().outcome, Outcome::Skipped);
    }
}

#[tokio::test]
async fn a_category_with_nothing_declared_is_skipped_and_not_sent() {
    let (base, fake) = start_fake().await;
    let mut defs = Definitions::new();
    defs.module("orders").event_type(OPENED, "Order opened", "");
    let report = sync(&client(&base, true), &catalog(&defs), SyncMode::Apply)
        .await
        .unwrap();
    assert_eq!(fake.paths(), [sync_path("event-types")]);
    assert_eq!(report.categories.len(), Category::ALL.len());
    for c in &report.categories {
        let expected = if c.category == Category::EventTypes {
            Outcome::Synced
        } else {
            Outcome::Skipped
        };
        assert_eq!(c.outcome, expected, "{}", c.category);
    }
    assert_eq!(
        report.of(Category::Roles).unwrap().describe(),
        "ROLES           SKIPPED"
    );
}

#[tokio::test]
async fn a_dry_run_makes_no_request_and_reports_the_codes() {
    let (base, fake) = start_fake().await;
    let platform = client(&base, true);
    let cat = catalog(&full_definitions());
    let report = sync(&platform, &cat, SyncMode::DryRun).await.unwrap();
    assert!(fake.calls().is_empty());
    for c in &report.categories {
        let expected = match c.category {
            Category::MailTypes
            | Category::Push
            | Category::Flags
            | Category::Meters
            | Category::Resources => Outcome::Skipped,
            Category::Roles
            | Category::EventTypes
            | Category::Connections
            | Category::DispatchPools
            | Category::Subscriptions
            | Category::Processes
            | Category::ScheduledJobs
            | Category::Docs => Outcome::WouldSync,
        };
        assert_eq!(c.outcome, expected, "{}", c.category);
    }
    let events = report.of(Category::EventTypes).unwrap();
    assert_eq!(events.sent, 2);
    assert_eq!(events.codes, [OPENED, CLOSED]);
    assert_eq!(
        events.describe(),
        format!("EVENT_TYPES     WOULD_SYNC would send 2: {OPENED}, {CLOSED}")
    );

    let mut out = Vec::new();
    let code = SyncCommand::new(platform, cat)
        .execute(&["--dry-run".to_owned()], &mut out)
        .await;
    assert_eq!(code, 0);
    let text = String::from_utf8(out).unwrap();
    assert!(
        text.contains("ROLES           WOULD_SYNC would send 2: viewer, editor"),
        "{text}"
    );
    assert!(text.ends_with("dry run: nothing was sent\n"), "{text}");
    assert!(
        fake.calls().is_empty(),
        "the command's dry run sends nothing either"
    );
}

#[tokio::test]
async fn a_failing_category_does_not_stop_the_rest_and_the_command_exits_1() {
    let (base, fake) = start_fake().await;
    fake.answer(
        &sync_path("event-types"),
        500,
        json!({"code": "INTERNAL", "message": "the platform broke"}),
    );
    let platform = client(&base, true);
    let cat = catalog(&full_definitions());

    let err = sync(&platform, &cat, SyncMode::Apply).await.unwrap_err();
    let SyncError::Failed(report) = &err else {
        panic!("expected Failed, got {err:?}");
    };
    assert_eq!(fake.paths().len(), 8, "every category was attempted");
    let failed: Vec<Category> = report
        .categories
        .iter()
        .filter(|c| c.outcome == Outcome::Failed)
        .map(|c| c.category)
        .collect();
    assert_eq!(failed, [Category::EventTypes]);
    let events = report.of(Category::EventTypes).unwrap();
    assert!(events.message.contains("500"), "{}", events.message);
    assert!(
        events.message.contains("the platform broke"),
        "{}",
        events.message
    );
    assert_eq!(report.of(Category::Docs).unwrap().outcome, Outcome::Synced);
    assert!(
        err.to_string()
            .starts_with("definition sync failed: EVENT_TYPES ("),
        "{err}"
    );

    let mut out = Vec::new();
    let code = SyncCommand::new(platform, cat).execute(&[], &mut out).await;
    assert_eq!(code, 1);
    let text = String::from_utf8(out).unwrap();
    assert!(text.contains("EVENT_TYPES     FAILED"), "{text}");
    assert!(text.contains("DOCS            SYNCED"), "{text}");
    assert!(text.ends_with("sync failed\n"), "{text}");
}

#[tokio::test]
async fn a_disabled_module_and_a_bad_argument_exit_2_and_send_nothing() {
    let (base, fake) = start_fake().await;
    let cat = catalog(&full_definitions());

    let disabled = client(&base, false);
    assert_eq!(
        sync(&disabled, &cat, SyncMode::Apply).await.unwrap_err(),
        SyncError::Disabled
    );
    let mut out = Vec::new();
    let command = SyncCommand::new(disabled, cat.clone());
    assert_eq!(command.execute(&[], &mut out).await, 2);
    assert_eq!(
        String::from_utf8(out).unwrap(),
        "Logres is disabled (logres.enabled=false); nothing to sync\n"
    );
    let mut out = Vec::new();
    assert_eq!(
        command.execute(&["--dry-run".to_owned()], &mut out).await,
        2
    );

    let mut out = Vec::new();
    let enabled = SyncCommand::new(client(&base, true), cat);
    assert_eq!(enabled.execute(&["--force".to_owned()], &mut out).await, 2);
    assert_eq!(
        String::from_utf8(out).unwrap(),
        "unknown argument: --force\nusage: sync [--dry-run]\n"
    );
    assert!(fake.calls().is_empty());
}

#[test]
fn the_catalog_reports_every_problem_naming_the_module() {
    let mut defs = Definitions::new();
    defs.module("orders")
        .event_type("billing:sales:order:opened", "Opened", "")
        .event_type("orders:sales:Order:opened", "Opened", "")
        .event_type(CLOSED, " ", "")
        .event_type(CLOSED, "Closed again", "")
        .subscription(SubscriptionDef::new(
            "no-events",
            "No events",
            "https://x.example.com/h",
            [""; 0],
        ))
        .subscription(SubscriptionDef::new(
            "bad-target",
            "Bad target",
            "ftp://x.example.com",
            [OPENED],
        ))
        .subscription(SubscriptionDef::new(
            "path-target",
            "Path target",
            "/fc/dispatch",
            [OPENED],
        ))
        .scheduled_job(ScheduledJobDef::new(
            "five-fields",
            "Five fields",
            "0 2 * * *",
        ))
        .scheduled_job(ScheduledJobDef::new("Nightly", "Nightly", "0 0 2 * * *"))
        .docs("Not A Slug", "text");
    defs.module("roles")
        .role(RoleDef::new("billing:viewer", [READ]))
        .role(RoleDef::new("admin", ["orders:admin:*:*"]))
        .role(RoleDef::new("orders:admin", [READ]));

    let found = problems(&defs, &CatalogConfig::default());
    let expect = [
        "orders: billing:sales:order:opened: event type code must start with the application 'orders'",
        "orders: orders:sales:Order:opened: event type code must be {application}:{domain}:{aggregate}:{action}",
        "orders: orders:sales:order:closed: name is blank",
        "orders: orders:sales:order:closed: duplicate event type, already declared by module 'orders'",
        "orders: no-events: a subscription needs at least one event type",
        "orders: bad-target: target must be an absolute http(s) URL or a path starting with '/'",
        "orders: path-target: target '/fc/dispatch' is a path; set logres.subscription-target-base-url",
        "orders: five-fields: cron '0 2 * * *' must have 6 fields",
        "orders: Nightly: scheduled job code must match",
        "orders: Not A Slug: documentation slug must be kebab-case",
        "roles: billing:viewer: role name must be '{role}' or 'orders:{role}'",
        "roles: orders:admin:*:*: permission of role 'admin' code must be",
        "roles: admin: duplicate role, already declared by module 'roles'",
    ];
    for want in expect {
        assert!(
            found.iter().any(|p| p.contains(want)),
            "missing problem containing {want:?} in {found:#?}"
        );
    }
    assert_eq!(found.len(), expect.len(), "{found:#?}");
}

fn operators_section() -> AdminSection {
    let mut section = AdminSection::new(
        "flags",
        "Feature flags",
        "/admin/flags",
        "orders:admin:flags:manage",
    );
    section.for_operators = true;
    section
}

#[test]
fn a_client_managed_role_must_not_grant_an_operators_only_permission() {
    let sections = [operators_section()];
    let config = CatalogConfig {
        targets: targets(),
        admin_sections: &sections,
    };
    let mut defs = Definitions::new();
    defs.module("roles").role(
        RoleDef::new("orders:client-admin", ["orders:admin:flags:manage"]).with_client_managed(),
    );
    let found = problems(&defs, &config);
    assert_eq!(found.len(), 1, "{found:#?}");
    assert_eq!(
        found[0],
        "flowcatalyst: roles: client-managed role 'client-admin' must not grant operators-only permission 'orders:admin:flags:manage'"
    );

    // the same role, not client-managed, may hold it
    let mut defs = Definitions::new();
    defs.module("roles")
        .role(RoleDef::new("operator", ["orders:admin:flags:manage"]));
    assert!(defs.catalog(&app(), &config).is_ok());
}

#[test]
fn the_admin_definitions_add_the_sections_permissions_and_one_role_that_grants_them() {
    let mut console = AdminSection::new("about", "About", "/admin", "orders:admin:console:view");
    console.for_operators = false;
    let sections = [console, operators_section()];
    let config = CatalogConfig {
        targets: targets(),
        admin_sections: &sections,
    };

    let mut defs = Definitions::new();
    defs.module("roles").role(RoleDef::new("viewer", [READ]));
    defs.admin_definitions(&sections);
    let cat = defs.catalog(&app(), &config).unwrap();
    let admin = cat.roles().iter().find(|r| r.name == "admin").unwrap();
    assert_eq!(admin.display_name, "Administrator");
    assert!(!admin.client_managed);
    assert_eq!(
        admin.permissions,
        ["orders:admin:console:view", "orders:admin:flags:manage"]
    );
    assert_eq!(cat.permissions().len(), 2);
    assert!(cat.permissions_without_role().is_empty());

    // an application that declares the role itself keeps it; the permissions are still declared
    let mut defs = Definitions::new();
    defs.module("roles").role(
        RoleDef::new("orders:admin", ["orders:admin:console:view"]).with_display_name("Boss"),
    );
    defs.admin_definitions(&sections);
    let cat = defs.catalog(&app(), &config).unwrap();
    let admins: Vec<_> = cat.roles().iter().filter(|r| r.name == "admin").collect();
    assert_eq!(admins.len(), 1);
    assert_eq!(admins[0].display_name, "Boss");
    assert_eq!(
        cat.permissions_without_role(),
        ["orders:admin:flags:manage"]
    );

    // no sections, nothing added
    let mut defs = Definitions::new();
    defs.admin_definitions(&[]);
    assert!(defs.catalog(&app(), &config).unwrap().roles().is_empty());
}

#[test]
fn targets_resolve_against_the_base_only_when_they_are_paths() {
    let mut defs = Definitions::new();
    defs.module("orders")
        .subscription(SubscriptionDef::new(
            "own",
            "Own",
            "/fc/dispatch/own",
            [OPENED],
        ))
        .subscription(SubscriptionDef::new(
            "other",
            "Other",
            "https://other.example.com/hook",
            [OPENED],
        ))
        .scheduled_job(
            ScheduledJobDef::new("at-path", "At path", "0 0 2 * * *")
                .with_target_url("/jobs/close"),
        )
        .scheduled_job(
            ScheduledJobDef::new("elsewhere", "Elsewhere", "0 0 3 * * *")
                .with_cron("0 30 3 * * *")
                .with_target_url("https://jobs.example.com/run"),
        );
    let cat = catalog(&defs);
    let subs: Vec<&str> = cat
        .subscriptions()
        .iter()
        .map(|s| s.target.as_str())
        .collect();
    assert_eq!(
        subs,
        [
            "https://orders.example.com/fc/dispatch/own",
            "https://other.example.com/hook"
        ]
    );
    let jobs: Vec<Option<&str>> = cat
        .scheduled_jobs()
        .iter()
        .map(|j| j.target_url.as_deref())
        .collect();
    assert_eq!(
        jobs,
        [
            Some("https://orders.example.com/jobs/close"),
            Some("https://jobs.example.com/run")
        ]
    );
    assert_eq!(
        cat.scheduled_jobs()[1].job.crons(),
        ["0 0 3 * * *", "0 30 3 * * *"]
    );

    // with no base nothing is guessed: a job with no target is sent without one
    let mut defs = Definitions::new();
    defs.module("orders").scheduled_job(ScheduledJobDef::new(
        "no-target",
        "No target",
        "0 0 2 * * *",
    ));
    let cat = defs.catalog(&app(), &CatalogConfig::default()).unwrap();
    assert_eq!(cat.scheduled_jobs()[0].target_url, None);
}

fn public_push_jwks() -> Value {
    json!({
        "keys": [{
            "kty": "OKP",
            "crv": "Ed25519",
            "kid": "test-2026-a",
            "x": "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
            "alg": "EdDSA",
            "use": "sig"
        }]
    })
}

/// One definition of every single category (all 13: the 8 core categories plus mail types, push,
/// feature flags, meters, and MCP protected resource).
fn all_categories_definitions() -> Definitions {
    let mut defs = full_definitions();
    defs.module("mail")
        .mail_type(
            MailTypeDef::new("orders:billing:invoice:issued", "Invoice issued")
                .with_description("Sent to the customer when an invoice is issued.")
                .with_repeat_window_seconds(3600),
        )
        .mail_type(MailTypeDef::new(
            "orders:auth:session:sign-in-code",
            "Sign-in code",
        ));
    defs.module("push").push(PushSyncDef::new(
        [
            PushRuleDef::new("orders:order:{id}", ["orders:order:view"]),
            PushRuleDef::new("orders:user:{principal}", [""; 0]),
            PushRuleDef::public("orders:public"),
        ],
        public_push_jwks(),
    ));
    defs.module("flags")
        .flag(
            FlagDef::bool_flag("locating.enabled", false)
                .with_description("Resolve addresses via Pinpoint")
                .with_governance(FlagGovernance::ClientManaged)
                .expose_to_client(true),
        )
        .flag(
            FlagDef::enum_flag("routing.solver", ["standard", "integral"], "standard")
                .with_description("Routing backend")
                .with_lifecycle(FlagLifecycle::Release)
                .with_review_after("2027-06-01"),
        );
    defs.module("metering")
        .meter(MeterDef::new(
            "orders:fulfilment:shipment:dispatched",
            "count",
            "Shipments dispatched",
            "One per shipment.",
        ))
        .meter(MeterDef::new(
            "orders:documents:document:pages-rendered",
            "pages",
            "Pages rendered",
            "",
        ));
    defs.module("mcp").resource(ResourceDef::mcp_endpoint(
        "HTTPS://Orders.Example.com:443/mcp",
        "orders",
    ));
    defs
}

#[tokio::test]
async fn all_13_categories_sync_in_exact_order_in_one_report_with_expected_payloads() {
    let (base, fake) = start_fake().await;
    fake.answer(
        &sync_path("mail-types"),
        200,
        json!({
            "applicationCode": "orders",
            "created": 2,
            "updated": 0,
            "deleted": 0,
            "syncedCodes": ["orders:billing:invoice:issued", "orders:auth:session:sign-in-code"]
        }),
    );
    fake.answer(
        &sync_path("push"),
        200,
        json!({
            "applicationCode": "orders",
            "rules": {"created": 3, "updated": 0, "deleted": 0},
            "keys": {"created": 1, "updated": 0, "deleted": 0},
            "syncedPatterns": ["orders:order:{id}", "orders:user:{principal}", "orders:public"],
            "syncedKids": ["test-2026-a"]
        }),
    );
    fake.answer(
        &sync_path("flags"),
        200,
        json!({
            "applicationCode": "orders",
            "created": 2,
            "updated": 0,
            "orphaned": 1,
            "syncedKeys": ["locating.enabled", "routing.solver"],
            "revision": "1"
        }),
    );
    fake.answer(
        &sync_path("meters"),
        200,
        json!({
            "applicationCode": "orders",
            "created": 2,
            "updated": 0,
            "deleted": 0,
            "syncedCodes": [
                "orders:fulfilment:shipment:dispatched",
                "orders:documents:document:pages-rendered"
            ]
        }),
    );
    fake.answer(
        &sync_path("resources"),
        200,
        json!({
            "applicationCode": "orders",
            "created": 1,
            "updated": 0,
            "deleted": 0,
            "syncedCodes": []
        }),
    );

    let cat = catalog(&all_categories_definitions());
    let report = sync(&client(&base, true), &cat, SyncMode::Apply)
        .await
        .unwrap();

    // Exact category and HTTP request order: MAIL_TYPES right after EVENT_TYPES, RESOURCES last.
    assert_eq!(
        fake.paths(),
        [
            "roles",
            "event-types",
            "mail-types",
            "connections",
            "dispatch-pools",
            "subscriptions",
            "processes",
            "scheduled-jobs",
            "docs",
            "push",
            "flags",
            "meters",
            "resources",
        ]
        .map(sync_path)
    );
    assert_eq!(
        report
            .categories
            .iter()
            .map(|c| c.category)
            .collect::<Vec<_>>(),
        Category::ALL
    );
    assert_eq!(
        report.categories.last().unwrap().category,
        Category::Resources
    );
    for c in &report.categories {
        assert_eq!(c.outcome, Outcome::Synced, "{}", c.category);
    }

    // Mail types payload: empty description omitted, repeatWindowSeconds: 0 preserved.
    assert_eq!(
        fake.body_of(&sync_path("mail-types")),
        json!({
            "mailTypes": [
                {
                    "code": "orders:billing:invoice:issued",
                    "name": "Invoice issued",
                    "description": "Sent to the customer when an invoice is issued.",
                    "repeatWindowSeconds": 3600
                },
                {
                    "code": "orders:auth:session:sign-in-code",
                    "name": "Sign-in code",
                    "repeatWindowSeconds": 0
                }
            ]
        })
    );
    let mail = report.of(Category::MailTypes).unwrap();
    assert_eq!((mail.sent, mail.created), (2, 2));
    assert!(mail.describe().starts_with("MAIL_TYPES"));

    // Push payload: rules + public JWKS, never private key material.
    let push_body = fake.body_of(&sync_path("push"));
    assert_eq!(
        push_body,
        json!({
            "rules": [
                {"pattern": "orders:order:{id}", "requires": ["orders:order:view"]},
                {"pattern": "orders:user:{principal}"},
                {"pattern": "orders:public", "public": true}
            ],
            "keys": public_push_jwks()
        })
    );
    let push = report.of(Category::Push).unwrap();
    assert_eq!((push.sent, push.created), (3, 3));
    assert_eq!(
        push.codes,
        [
            "orders:order:{id}",
            "orders:user:{principal}",
            "orders:public"
        ]
    );
    assert!(push.describe().starts_with("PUSH"));

    // Flags payload: defaultValue: false preserved, exposeToClient omitted when false, orphaned reported.
    assert_eq!(
        fake.body_of(&sync_path("flags")),
        json!({
            "flags": [
                {
                    "key": "locating.enabled",
                    "valueType": "BOOL",
                    "defaultValue": false,
                    "description": "Resolve addresses via Pinpoint",
                    "lifecycle": "RELEASE",
                    "governance": "CLIENT_MANAGED",
                    "exposeToClient": true
                },
                {
                    "key": "routing.solver",
                    "valueType": "ENUM",
                    "allowedValues": ["standard", "integral"],
                    "defaultValue": "standard",
                    "description": "Routing backend",
                    "lifecycle": "RELEASE",
                    "governance": "OPERATORS_ONLY",
                    "reviewAfter": "2027-06-01"
                }
            ]
        })
    );
    let flags = report.of(Category::Flags).unwrap();
    assert_eq!((flags.sent, flags.created), (2, 2));
    assert_eq!(flags.message, "1 orphaned");
    assert_eq!(flags.codes, ["locating.enabled", "routing.solver"]);
    assert!(
        flags.describe().contains("1 orphaned"),
        "{}",
        flags.describe()
    );

    // Meters payload: description always present (even empty), matching Go & seroni-metering.
    assert_eq!(
        fake.body_of(&sync_path("meters")),
        json!({
            "meters": [
                {
                    "code": "orders:fulfilment:shipment:dispatched",
                    "name": "Shipments dispatched",
                    "description": "One per shipment.",
                    "unit": "count"
                },
                {
                    "code": "orders:documents:document:pages-rendered",
                    "name": "Pages rendered",
                    "description": "",
                    "unit": "pages"
                }
            ]
        })
    );
    let meters = report.of(Category::Meters).unwrap();
    assert_eq!((meters.sent, meters.created), (2, 2));

    // Resources payload: URI canonicalized (lowercase scheme/host, :443 dropped), syncedCodes fallback keeps URI.
    assert_eq!(
        fake.body_of(&sync_path("resources")),
        json!({
            "resources": [
                {"uri": "https://orders.example.com/mcp", "name": "orders tools"}
            ]
        })
    );
    let resources = report.of(Category::Resources).unwrap();
    assert_eq!((resources.sent, resources.created), (1, 1));
    assert_eq!(resources.codes, ["https://orders.example.com/mcp"]);
    assert!(resources.describe().starts_with("RESOURCES"));
}

#[tokio::test]
async fn dry_run_covers_all_13_categories_with_zero_requests() {
    let (base, fake) = start_fake().await;
    let cat = catalog(&all_categories_definitions());
    let report = sync(&client(&base, true), &cat, SyncMode::DryRun)
        .await
        .unwrap();
    assert!(fake.calls().is_empty());
    assert_eq!(report.categories.len(), 13);
    for c in &report.categories {
        assert_eq!(c.outcome, Outcome::WouldSync, "{}", c.category);
    }
    assert_eq!(
        report.of(Category::MailTypes).unwrap().codes,
        [
            "orders:billing:invoice:issued",
            "orders:auth:session:sign-in-code"
        ]
    );
    assert_eq!(
        report.of(Category::Push).unwrap().codes,
        [
            "orders:order:{id}",
            "orders:user:{principal}",
            "orders:public"
        ]
    );
    assert_eq!(
        report.of(Category::Flags).unwrap().codes,
        ["locating.enabled", "routing.solver"]
    );
    assert_eq!(
        report.of(Category::Meters).unwrap().codes,
        [
            "orders:fulfilment:shipment:dispatched",
            "orders:documents:document:pages-rendered"
        ]
    );
    assert_eq!(
        report.of(Category::Resources).unwrap().codes,
        ["https://orders.example.com/mcp"]
    );
}

#[tokio::test]
async fn resource_taken_and_resource_reserved_explain_what_to_do_without_stopping_other_categories()
{
    let cases = [
        (
            "RESOURCE_TAKEN",
            409,
            "the platform refused the MCP endpoint https://orders.example.com/mcp as a resource: RESOURCE_TAKEN, another application holds it (the platform says: held by billing). Set mcp.public-url to this application's own address",
        ),
        (
            "RESOURCE_RESERVED",
            400,
            "the platform refused the MCP endpoint https://orders.example.com/mcp as a resource: RESOURCE_RESERVED, it is on the platform's own origin (the platform says: held by billing). Serve the endpoint at this application's own address",
        ),
        (
            "RESOURCE_URI_INVALID",
            400,
            "the platform refused the MCP endpoint https://orders.example.com/mcp as a resource: RESOURCE_URI_INVALID (the platform says: held by billing)",
        ),
    ];

    for (code, status, want) in cases {
        let (base, fake) = start_fake().await;
        fake.answer(
            &sync_path("resources"),
            status,
            json!({"error": code, "message": "held by billing"}),
        );
        let cat = catalog(&all_categories_definitions());
        let err = sync(&client(&base, true), &cat, SyncMode::Apply)
            .await
            .unwrap_err();
        let SyncError::Failed(report) = &err else {
            panic!("{code}: expected SyncError::Failed, got {err:?}");
        };
        let res = report.of(Category::Resources).unwrap();
        assert_eq!(res.outcome, Outcome::Failed, "{code}");
        assert!(
            res.message.contains(want),
            "{code}: message {:?} did not contain {:?}",
            res.message,
            want
        );
        assert!(
            err.to_string().contains("RESOURCES ("),
            "{code}: error {err}"
        );
        // Every preceding category was still synced.
        assert_eq!(report.of(Category::Roles).unwrap().outcome, Outcome::Synced);
        assert_eq!(
            report.of(Category::Meters).unwrap().outcome,
            Outcome::Synced
        );
    }
}

#[test]
fn catalog_validates_mail_types_push_flags_meters_and_resources() {
    let mut defs = Definitions::new();
    defs.module("mail")
        .mail_type(MailTypeDef::new("billing:a:b:c", "Foreign"))
        .mail_type(MailTypeDef::new("orders:bad_seg:b:c", "Bad seg"))
        .mail_type(MailTypeDef::new("orders:a:b:c", " ").with_repeat_window_seconds(90_000));
    defs.module("push").push(PushSyncDef::new(
        [
            PushRuleDef::new("billing:order:{id}", ["billing:order:view"]),
            PushRuleDef::new("orders:open", [""; 0]),
            PushRuleDef {
                pattern: "orders:pub".to_owned(),
                requires: vec!["orders:a:b:c".to_owned()],
                public: true,
            },
        ],
        json!({"keys": [{"kty": "OKP", "kid": "k1", "d": "secret-private-key"}]}),
    ));
    defs.module("flags")
        .flag(FlagDef::bool_flag("BadKey", true))
        .flag(FlagDef::enum_flag("bad.enum", ["a", "b"], "missing"));
    defs.module("metering")
        .meter(MeterDef::new("billing:a:b:c", "count", "Foreign", ""))
        .meter(MeterDef::new("orders:a:b:c", "BAD_UNIT", " ", ""));
    defs.module("mcp")
        .resource(ResourceDef::new(
            "http://orders.example.com/mcp",
            "orders tools",
        ))
        .resource(ResourceDef::new(
            "https://orders.example.com/mcp",
            "orders tools",
        ))
        .resource(ResourceDef::new(
            "HTTPS://Orders.Example.com:443/mcp",
            "dup",
        ));

    let found = problems(&defs, &CatalogConfig::default());
    let expect = [
        "mail: billing:a:b:c: mail type code must start with the application 'orders'",
        "mail: orders:bad_seg:b:c: mail type code must be {application}:{subdomain}:{aggregate}:{message}",
        "mail: orders:a:b:c: name is blank",
        "mail: orders:a:b:c: repeatWindowSeconds must be 0 (off) to 86400",
        "push: push.keys: push JWKS keys[0] contains private key material ('d')",
        "push: billing:order:{id}: push rule pattern must start with the application 'orders'",
        "push: orders:open: a protected push rule needs a {principal} placeholder or at least one required permission",
        "push: orders:pub: a public push rule must not require permissions",
        "flags: BadKey: feature flag key must match",
        "flags: bad.enum: ENUM feature flag defaultValue must be one of allowedValues",
        "metering: billing:a:b:c: meter code must start with the application 'orders'",
        "metering: orders:a:b:c: meter unit 'BAD_UNIT' must match",
        "metering: orders:a:b:c: name must be 1 to 100 characters",
        "mcp: http://orders.example.com/mcp: protected resource URI must use https",
        "mcp: https://orders.example.com/mcp: duplicate protected resource",
    ];
    for want in expect {
        assert!(
            found.iter().any(|p| p.contains(want)),
            "missing problem containing {want:?} in {found:#?}"
        );
    }
    assert_eq!(found.len(), expect.len(), "{found:#?}");
}

struct SyncOnBootTestModule;

impl Module for SyncOnBootTestModule {
    type Declared = SettingHandle<bool, Present>;

    fn id(&self) -> ModuleId {
        ModuleId::of("flowcatalyst")
    }

    fn declare(self, d: &mut Declarations<'_>) -> Self::Declared {
        d.claim_component("logres");
        d.claim_legacy_component("flowcatalyst");
        d.setting(settings::SYNC_ON_BOOT)
    }
}

async fn boot_with_sync_on_boot(
    env_pairs: &[(&str, &str)],
    platform: Arc<PlatformClient>,
    cat: Catalog,
) -> (Built, SettingHandle<bool, Present>) {
    let mut app = AppBuilder::new(AppName::of("orders"))
        .environment(Environment::from_pairs(env_pairs.iter().copied()));
    let sync_on_boot = app.module(SyncOnBootTestModule);
    let configured = app.configure().await.unwrap();
    let shared_cat = Arc::new(cat);
    let built = configured
        .build(async move |boot: &mut Boot| {
            boot.command(SyncCommand::from_shared(
                Arc::clone(&platform),
                Arc::clone(&shared_cat),
            ));
            register_sync_on_boot(boot, sync_on_boot, platform, shared_cat);
            Ok(())
        })
        .await
        .unwrap();
    (built, sync_on_boot)
}

#[tokio::test]
async fn sync_on_boot_runs_all_categories_in_started_and_never_stops_startup_on_failure() {
    // 1. Enabled + platform healthy -> runs full sync synchronously during start().
    let (base, fake) = start_fake().await;
    let (built, _) = boot_with_sync_on_boot(
        &[("LOGRES_SYNC_ON_BOOT", "true")],
        client(&base, true),
        catalog(&all_categories_definitions()),
    )
    .await;
    assert!(
        fake.calls().is_empty(),
        "sync on boot must not run before start()"
    );
    let running = built.start().await.unwrap();
    assert_eq!(
        fake.paths(),
        [
            "roles",
            "event-types",
            "mail-types",
            "connections",
            "dispatch-pools",
            "subscriptions",
            "processes",
            "scheduled-jobs",
            "docs",
            "push",
            "flags",
            "meters",
            "resources",
        ]
        .map(sync_path)
    );
    running.shutdown().await;

    // 2. Enabled + sync failure -> every category attempted, error logged, start-up STILL succeeds
    // (flowcatalyst contract section 4a, matching Go & Java).
    let (base, fake) = start_fake().await;
    fake.answer(
        &sync_path("event-types"),
        500,
        json!({"code": "INTERNAL", "message": "platform down"}),
    );
    let platform = client(&base, true);
    let cat = catalog(&all_categories_definitions());
    let (built, _) = boot_with_sync_on_boot(
        &[("LOGRES_SYNC_ON_BOOT", "true")],
        Arc::clone(&platform),
        cat.clone(),
    )
    .await;
    let running = built
        .start()
        .await
        .expect("failed sync on boot must never stop start-up");
    assert_eq!(fake.paths().len(), 13, "all 13 categories attempted");
    running.shutdown().await;

    // Direct SyncOnBoot::run surfaces the SyncError while still logging non-fatally.
    let hook = SyncOnBoot::new(platform, Arc::new(cat), true);
    assert!(hook.is_active());
    let res = hook.run().await.unwrap();
    assert!(matches!(res, Err(SyncError::Failed(_))));
}

#[tokio::test]
async fn sync_on_boot_is_still_read_under_its_legacy_key_flowcatalyst_sync_on_boot() {
    // The legacy spelling (`flowcatalyst.sync.on-boot`, env FLOWCATALYST_SYNC_ON_BOOT) is read
    // like the canonical one (config-and-code contract section 8a).
    let (base, fake) = start_fake().await;
    let (built, _) = boot_with_sync_on_boot(
        &[("FLOWCATALYST_SYNC_ON_BOOT", "true")],
        client(&base, true),
        catalog(&all_categories_definitions()),
    )
    .await;
    let running = built.start().await.unwrap();
    assert_eq!(
        fake.paths().len(),
        13,
        "the legacy variable turns sync on boot on"
    );
    running.shutdown().await;

    // Both spellings given is a start-up problem, even with equal values.
    let mut app = AppBuilder::new(AppName::of("orders")).environment(Environment::from_pairs([
        ("LOGRES_SYNC_ON_BOOT", "true"),
        ("FLOWCATALYST_SYNC_ON_BOOT", "true"),
    ]));
    let _ = app.module(SyncOnBootTestModule);
    assert!(app.configure().await.is_err());
}

#[tokio::test]
async fn sync_on_boot_skips_when_off_by_default_or_platform_disabled_or_running_command() {
    // 1. Default (logres.sync.on-boot unset -> false): zero requests.
    let (base, fake) = start_fake().await;
    let (built, _) = boot_with_sync_on_boot(
        &[],
        client(&base, true),
        catalog(&all_categories_definitions()),
    )
    .await;
    let running = built.start().await.unwrap();
    assert!(fake.calls().is_empty(), "sync on boot is off by default");
    running.shutdown().await;

    // 2. logres.sync.on-boot=true, logres.enabled=false: skipped cleanly.
    let (base, fake) = start_fake().await;
    let disabled = client(&base, false);
    let cat = catalog(&all_categories_definitions());
    let hook = SyncOnBoot::new(Arc::clone(&disabled), Arc::new(cat.clone()), true);
    assert!(!hook.is_active());
    assert!(hook.run().await.is_none());
    let (built, _) =
        boot_with_sync_on_boot(&[("LOGRES_SYNC_ON_BOOT", "true")], disabled, cat.clone()).await;
    let running = built.start().await.unwrap();
    assert!(
        fake.calls().is_empty(),
        "disabled platform must skip sync on boot"
    );
    running.shutdown().await;

    // 3. Running the `sync` CLI command with LOGRES_SYNC_ON_BOOT=true does not double-sync.
    let (base, fake) = start_fake().await;
    let (built, _) =
        boot_with_sync_on_boot(&[("LOGRES_SYNC_ON_BOOT", "true")], client(&base, true), cat).await;
    let mut out = Vec::new();
    let exit = built.run_command("sync", Vec::new(), &mut out).await;
    assert_eq!(exit, Some(ExitCode::SUCCESS));
    assert_eq!(
        fake.paths().len(),
        13,
        "command runs sync once; started actions do not run for a command"
    );

    // 4. Malformed LOGRES_SYNC_ON_BOOT fails configuration.
    let mut app = AppBuilder::new(AppName::of("orders"))
        .environment(Environment::from_pairs([("LOGRES_SYNC_ON_BOOT", "maybe")]));
    let _ = app.module(SyncOnBootTestModule);
    assert!(app.configure().await.is_err());
}
