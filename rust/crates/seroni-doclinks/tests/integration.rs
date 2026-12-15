//! Integration and unit tests for `seroni-doclinks` over PostgreSQL 18 (`docs/contracts/document-links.md`).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::{BTreeMap, HashSet};
use std::error::Error;
use std::fs;
use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use http::header::{ACCEPT_LANGUAGE, ALLOW, CACHE_CONTROL, CONTENT_DISPOSITION, REFERRER_POLICY};
use http::{HeaderMap, HeaderValue, Method, Request as HttpRequest};
use jiff::{SignedDuration, Timestamp};
use serde::Serialize;
use seroni_core::config::{Environment, Key, Optional, Setting};
use seroni_core::metrics::Metrics;
use seroni_core::{
    AppBuilder, AppName, ApplicationCode, Boot, BoxFuture, ClientId, Clock, Context, Declarations,
    Ids, ManualClock, Module, ModuleId, PrincipalId, StartupError,
};
use seroni_db::{DatabaseModule, Databases, Db};
use seroni_doclinks::testing::{
    Answer, alike, find, records, refused, refused_with, visit, visit_with,
};
use seroni_doclinks::{
    ClientGate, ClientPrefixFn, DEFAULT_EXPIRY, Document, DocumentLinksModule, InvalidLinkReason,
    Link, LinkOptions, Links, MAX_EXPIRY, MAX_USES_LIMIT, MIN_EXPIRY, OUTCOME_FAILED,
    OUTCOME_REDIRECTED, OUTCOME_REFUSED, REFUSED_EXPIRED, REFUSED_MALFORMED, REFUSED_MISSING,
    REFUSED_NOT_SERVED, REFUSED_REVOKED, REFUSED_UNKNOWN, REFUSED_USED_UP, RETENTION,
    RefusalPageFn, Revocation, TABLE_NAME, WriteLinkError, default_refusal_page, table,
};
use seroni_http::{DispatcherConfig, Router, TestClient};
use seroni_objectstore::routes as objectroutes;
use seroni_objectstore::{
    MemoryStore, ObjectStore, ObjectStoreError, ObjectStoreFactory, ObjectStores,
    ObjectStoresModule, StoredObject,
};
use seroni_partitions::{Interval, PartitionKey, PartitionManager};
use seroni_ratelimit::{
    MemoryRateLimiter, RateLimitOptions, RateLimitPolicy, client_address, rate_limit_middleware,
};
use seroni_usecase::{
    Authorized, ConflictPolicy, DomainEvent, EventMetadata, EventType, Grant, ModuleStep,
    OutboxModule, Plan, UseCase, UseCaseError, UseCaseName, UseCases, Valid,
};
use tower::ServiceExt;
use url::Url;

const BASE_URL: &str = "https://app.example.test";
const INVOICE_KEY: &str = "clients/acme/invoices/inv-1.pdf";

fn t0() -> Timestamp {
    "2026-12-04T10:00:00Z".parse().unwrap()
}

fn acme_ctx() -> Context {
    Context::new(ClientId::new("acme").unwrap())
        .with_principal(PrincipalId::new("usr_ann").unwrap())
        .with_application(ApplicationCode::new("orders").unwrap())
}

fn beta_ctx() -> Context {
    Context::new(ClientId::new("beta").unwrap())
        .with_principal(PrincipalId::new("usr_bob").unwrap())
        .with_application(ApplicationCode::new("orders").unwrap())
}

/// An object store driver that does NOT implement `Presigner` (to test `CANNOT_SIGN`).
struct PlainStore {
    name: String,
}

impl ObjectStore for PlainStore {
    fn name(&self) -> &str {
        &self.name
    }

    fn put<'a>(
        &'a self,
        _key: &'a str,
        _value: &'a [u8],
    ) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        Box::pin(async { Ok(()) })
    }

    fn put_object<'a>(
        &'a self,
        _key: &'a str,
        _value: &'a [u8],
        _content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        Box::pin(async { Ok(()) })
    }

    fn get<'a>(
        &'a self,
        _key: &'a str,
    ) -> BoxFuture<'a, Result<Option<Vec<u8>>, ObjectStoreError>> {
        Box::pin(async { Ok(None) })
    }

    fn get_object<'a>(
        &'a self,
        _key: &'a str,
    ) -> BoxFuture<'a, Result<Option<StoredObject>, ObjectStoreError>> {
        Box::pin(async { Ok(None) })
    }

    fn delete<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        Box::pin(async { Ok(()) })
    }
}

struct PlainStoreFactory;

impl ObjectStoreFactory for PlainStoreFactory {
    fn create<'a>(
        &'a self,
        name: &'a str,
        _environment: &'a str,
    ) -> BoxFuture<'a, Result<Arc<dyn ObjectStore>, String>> {
        let name = name.to_owned();
        Box::pin(async move { Ok(Arc::new(PlainStore { name }) as Arc<dyn ObjectStore>) })
    }
}

/// Mock `ClientGate` that can hold clients or simulate registry failure.
#[derive(Default)]
struct TestGate {
    held: Mutex<HashSet<String>>,
    failure: Mutex<Option<String>>,
}

impl TestGate {
    fn hold(&self, client: &str, is_held: bool) {
        let mut h = self.held.lock().unwrap();
        if is_held {
            h.insert(client.to_owned());
        } else {
            h.remove(client);
        }
    }

    fn set_failure(&self, msg: Option<&str>) {
        *self.failure.lock().unwrap() = msg.map(ToOwned::to_owned);
    }
}

impl ClientGate for TestGate {
    fn only_active<'a>(
        &'a self,
        clients: &'a [ClientId],
    ) -> BoxFuture<'a, Result<Vec<ClientId>, Box<dyn Error + Send + Sync>>> {
        let err = self.failure.lock().unwrap().clone();
        let active: Vec<ClientId> = {
            let held = self.held.lock().unwrap();
            clients
                .iter()
                .filter(|c| !held.contains(c.as_str()))
                .cloned()
                .collect()
        };
        Box::pin(async move {
            if let Some(msg) = err {
                return Err(Box::new(io::Error::other(msg)) as Box<dyn Error + Send + Sync>);
            }
            Ok(active)
        })
    }
}

/// Registers `seroni_partitions::migration_set()` so `fw_partition_passes` exists in test DBs.
struct PartitionsMigrationModule;

impl Module for PartitionsMigrationModule {
    type Declared = ();

    fn id(&self) -> ModuleId {
        seroni_partitions::MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) {
        d.migrations(seroni_partitions::migration_set());
    }
}

/// Minimal `auth` module stub declaring `auth.public-base-url` to verify fallback resolution.
struct FakeAuthModule;

impl Module for FakeAuthModule {
    type Declared = ();

    fn id(&self) -> ModuleId {
        ModuleId::of("auth")
    }

    fn declare(self, d: &mut Declarations<'_>) {
        d.claim_component("auth");
        let _ = d.setting(Setting::<String, Optional>::new(
            Key::of("auth.public-base-url"),
            "Auth public base URL.",
        ));
    }
}

/// Test domain event for use cases.
#[derive(Debug, Clone, Serialize)]
struct TestEvent {
    subject: String,
    #[serde(skip)]
    meta: EventMetadata,
}

impl TestEvent {
    fn new(ids: &Ids, cx: &Context, subject: impl Into<String>, now: Timestamp) -> Self {
        let subject = subject.into();
        let meta = EventMetadata::new(ids.generate(), Self::TYPE, &subject, now, cx);
        Self { subject, meta }
    }
}

impl DomainEvent for TestEvent {
    const TYPE: EventType = EventType::of("orders:billing:invoice:issued");

    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

struct StepUseCase<F> {
    clock: Arc<ManualClock>,
    ids: Ids,
    policy: ConflictPolicy,
    plan_fn: F,
}

impl<F> UseCase for StepUseCase<F>
where
    F: Fn(&Context) -> Result<Vec<ModuleStep<'static>>, UseCaseError> + Send + Sync,
{
    const NAME: UseCaseName = UseCaseName::of("test-doclinks-step");
    type Command = ();
    type Event = TestEvent;

    fn conflict_policy(&self) -> ConflictPolicy {
        self.policy
    }

    async fn authorize(
        &self,
        _cx: &Context,
        _cmd: Valid<'_, Self::Command>,
    ) -> Result<Grant, UseCaseError> {
        Ok(Grant::allowed())
    }

    async fn execute<'a>(
        &'a self,
        cx: &'a Context,
        _cmd: Authorized<'a, Self::Command>,
        _db: &'a Db,
    ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
        let steps = (self.plan_fn)(cx)?;
        let now = self.clock.now();
        let mut plan = Plan::emit(TestEvent::new(&self.ids, cx, "inv-1", now));
        for step in steps {
            plan = plan.and_step(step);
        }
        Ok(plan)
    }
}

#[derive(Default)]
struct RigOptions {
    env: Vec<(String, String)>,
    custom_prefix: Option<ClientPrefixFn>,
    no_table: bool,
    no_limit: bool,
    no_stores: bool,
    no_db: bool,
    per_hour: Option<i64>,
    gate: Option<Arc<dyn ClientGate>>,
    refusal_page: Option<RefusalPageFn>,
    with_fake_auth: bool,
}

struct Rig {
    clock: Arc<ManualClock>,
    ids: Ids,
    db: Db,
    stores: ObjectStores,
    links: Links,
    usecases: UseCases,
    client: TestClient,
    metrics: Metrics,
}

impl Rig {
    async fn put(&self, key: &str, body: &str) {
        let store = self.stores.get("invoices").unwrap();
        store.put(key, body.as_bytes()).await.unwrap();
    }

    async fn run<F>(&self, cx: &Context, f: F) -> Result<(), UseCaseError>
    where
        F: Fn(&Context) -> Result<Vec<ModuleStep<'static>>, UseCaseError> + Send + Sync,
    {
        self.run_with_policy(cx, ConflictPolicy::Fail, f).await
    }

    async fn run_with_policy<F>(
        &self,
        cx: &Context,
        policy: ConflictPolicy,
        f: F,
    ) -> Result<(), UseCaseError>
    where
        F: Fn(&Context) -> Result<Vec<ModuleStep<'static>>, UseCaseError> + Send + Sync,
    {
        let uc = StepUseCase {
            clock: Arc::clone(&self.clock),
            ids: self.ids.clone(),
            policy,
            plan_fn: f,
        };
        self.usecases.run(&uc, cx, ()).await.map(|_| ())
    }

    async fn make_link(
        &self,
        cx: &Context,
        doc: Document,
        reference: &str,
        opts: LinkOptions,
    ) -> Link {
        let made: Arc<Mutex<Option<Link>>> = Arc::new(Mutex::new(None));
        let made_c = Arc::clone(&made);
        let links = self.links.clone();
        let ref_s = reference.to_owned();
        self.run(cx, move |c| {
            let link = links
                .new_link(c, doc.clone(), &ref_s, opts.clone())
                .unwrap();
            let step = link.step();
            *made_c.lock().unwrap() = Some(link);
            Ok(vec![step])
        })
        .await
        .unwrap();
        made.lock().unwrap().take().unwrap()
    }

    async fn revoke(&self, cx: &Context, which: Revocation) {
        let links = self.links.clone();
        self.run(cx, move |c| {
            let step = links.revoke(c, which.clone()).unwrap();
            Ok(vec![step])
        })
        .await
        .unwrap();
    }

    fn metric_value(&self, name: &str, label_vals: &[&str]) -> f64 {
        let snap = self.metrics.snapshot();
        snap.families()
            .iter()
            .find(|f| f.name == name)
            .and_then(|f| {
                f.samples.iter().find(|s| {
                    s.label_values
                        .iter()
                        .map(String::as_str)
                        .eq(label_vals.iter().copied())
                })
            })
            .map_or(0.0, |s| s.value)
    }
}

async fn try_rig(opts: RigOptions) -> Result<Rig, StartupError> {
    let pg = seroni_test::postgres().await.unwrap();
    let test_db = pg.fresh_database().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let yaml = format!(
        "database:\n  default: main\n  instances:\n    main:\n      url: \"{}\"\n",
        test_db.url
    );
    fs::write(dir.path().join("application.yaml"), yaml).unwrap();
    let clock = Arc::new(ManualClock::starting_at(t0()));

    let mut env_pairs: BTreeMap<String, String> = BTreeMap::from([
        ("APP_ENV".to_owned(), "test".to_owned()),
        (
            "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL".to_owned(),
            BASE_URL.to_owned(),
        ),
        (
            "DOCUMENT_LINKS_PUBLIC_BASE_URL".to_owned(),
            BASE_URL.to_owned(),
        ),
    ]);
    for (k, v) in opts.env {
        env_pairs.insert(k, v);
    }

    let mut app = AppBuilder::new(AppName::of("doclinks-test"))
        .config_dir(dir.path())
        .clock(clock.clone())
        .environment(Environment::from_pairs(
            env_pairs
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect::<Vec<_>>(),
        ));

    if opts.with_fake_auth {
        app.module(FakeAuthModule);
    }
    let db_decl = app.module(DatabaseModule);
    app.module(PartitionsMigrationModule);
    app.module(OutboxModule);
    let os_decl = app.module(ObjectStoresModule);
    let mut dl_mod = DocumentLinksModule::new();
    if let Some(prefix) = opts.custom_prefix {
        dl_mod = dl_mod.with_client_prefix(move |c| prefix(c));
    }
    let dl_decl = app.module(dl_mod);

    let configured = app.configure().await?;
    let slot: Arc<Mutex<Option<Rig>>> = Arc::new(Mutex::new(None));
    let out = Arc::clone(&slot);
    let clock_c = Arc::clone(&clock);
    let gate = opts.gate;
    let refusal_page = opts.refusal_page;
    let per_hour = opts.per_hour;
    let no_table = opts.no_table;
    let no_limit = opts.no_limit;
    let no_stores = opts.no_stores;
    let no_db = opts.no_db;

    let _built = configured
        .build(async move |boot: &mut Boot| {
            let dbs = Databases::connect(boot, &db_decl).await?;
            dbs.migrate(boot).await?;
            let db = dbs.require_default("doclinks-test")?.clone();

            let tables = if no_table { vec![] } else { vec![table()] };
            let parts = PartitionManager::new(db.clone(), tables, boot.clock())
                .map_err(|e| StartupError::of(Some("partitions"), None, e.to_string()))?;
            if !no_table {
                parts
                    .run_pass(seroni_partitions::PassTrigger::Manual, Some("test"))
                    .await
                    .map_err(|e| StartupError::of(Some("partitions"), None, e.to_string()))?;
            }

            let stores = ObjectStores::builder()
                .declared(os_decl)
                .store("invoices", MemoryStore::new())
                .store("plain", PlainStoreFactory)
                .default_store("invoices")
                .build(boot)
                .await?;

            let mut builder = Links::builder(&dl_decl);
            if !no_db {
                builder = builder.db(db.clone());
            }
            builder = builder.partitions(&parts);
            if !no_stores {
                builder = builder.stores(stores.clone());
            }
            if !no_limit {
                let burst = per_hour.unwrap_or(1_000);
                let policy = RateLimitPolicy::of(burst, Duration::from_secs(3600)).unwrap();
                let limiter = Arc::new(
                    MemoryRateLimiter::new(
                        "doclinks-test",
                        policy,
                        seroni_ratelimit::DEFAULT_MAX_KEYS,
                    )
                    .unwrap(),
                );
                let mw = rate_limit_middleware(
                    limiter,
                    client_address(),
                    RateLimitOptions {
                        metrics: Some(boot.metrics().clone()),
                        ..RateLimitOptions::default()
                    },
                )
                .map_err(|e| StartupError::of(Some("ratelimit"), None, e.to_string()))?;
                builder = builder.limit(mw);
            }
            if let Some(g) = gate {
                builder = builder.clients(g);
            }
            if let Some(p) = refusal_page {
                builder = builder.refusal_page(move |lang| p(lang));
            }

            let links = builder.build(boot).await?;
            let usecases = UseCases::build(boot, &dbs)?;

            let mut router = Router::new();
            objectroutes::mount(&mut router, stores.clone());
            links.mount(&mut router);
            let dispatcher = router
                .build(DispatcherConfig {
                    metrics: Some(boot.metrics().clone()),
                    ..DispatcherConfig::default()
                })
                .map_err(|errs| StartupError::of(Some("http"), None, errs.join("; ")))?;

            let client = TestClient::new(dispatcher);
            *out.lock().unwrap() = Some(Rig {
                clock: clock_c,
                ids: boot.ids().clone(),
                db,
                stores,
                links,
                usecases,
                client,
                metrics: boot.metrics().clone(),
            });
            Ok(())
        })
        .await?;

    let rig = slot.lock().unwrap().take().unwrap();
    Ok(rig)
}

async fn new_rig(opts: RigOptions) -> Rig {
    try_rig(opts).await.expect("rig should build")
}

#[test]
fn table_declaration_matches_contract() {
    let t = table();
    assert_eq!(t.table, TABLE_NAME);
    assert_eq!(t.interval, Interval::Week);
    assert_eq!(t.key, PartitionKey::by_id("dl"));
    assert_eq!(t.lookahead, 4);
    assert_eq!(t.retention, Some(RETENTION));
    assert_eq!(MAX_EXPIRY + Duration::from_secs(15 * 24 * 3600), RETENTION);
}

#[tokio::test]
async fn build_reports_every_startup_problem_at_once() {
    let err = try_rig(RigOptions {
        env: vec![
            (
                "DOCUMENT_LINKS_PUBLIC_BASE_URL".to_owned(),
                "ftp://files.example.test".to_owned(),
            ),
            ("DOCUMENT_LINKS_PATH".to_owned(), "/links/".to_owned()),
        ],
        custom_prefix: Some(Arc::new(|c: &ClientId| format!("clients/{c}"))),
        no_table: true,
        no_limit: true,
        no_stores: true,
        no_db: true,
        ..RigOptions::default()
    })
    .await
    .err()
    .expect("build must fail");

    let text = err.to_string();
    for want in [
        "document-links.public-base-url",
        "must be an https URL",
        "document-links.path",
        "no rate limit",
        "fw_document_links is not registered with the partition manager",
        "no object stores",
        "Build needs the database",
        "must answer a prefix that ends with /",
    ] {
        assert!(text.contains(want), "missing {want:?} in:\n{text}");
    }
}

#[tokio::test]
async fn build_requires_public_base_url_and_supports_auth_fallback() {
    let err = try_rig(RigOptions {
        env: vec![("DOCUMENT_LINKS_PUBLIC_BASE_URL".to_owned(), String::new())],
        ..RigOptions::default()
    })
    .await
    .err()
    .expect("missing base URL must fail");
    assert!(err.to_string().contains("no public base URL"), "{err}");

    let err = try_rig(RigOptions {
        env: vec![(
            "DOCUMENT_LINKS_PUBLIC_BASE_URL".to_owned(),
            "https://app.example.test/?x=1".to_owned(),
        )],
        ..RigOptions::default()
    })
    .await
    .err()
    .expect("query in base URL must fail");
    assert!(
        err.to_string().contains("without user, query or fragment"),
        "{err}"
    );

    let err = try_rig(RigOptions {
        env: vec![
            ("APP_ENV".to_owned(), "production".to_owned()),
            (
                "DOCUMENT_LINKS_PUBLIC_BASE_URL".to_owned(),
                "http://app.example.test".to_owned(),
            ),
            (
                "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL".to_owned(),
                "https://app.example.test".to_owned(),
            ),
            (
                "OBJECT_STORES_SIGNED_URLS_KEY".to_owned(),
                "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8".to_owned(),
            ),
        ],
        ..RigOptions::default()
    })
    .await
    .err()
    .expect("http outside local/test must fail");
    assert!(err.to_string().contains("must be https"), "{err}");

    // Fallback to auth.public-base-url when auth module is declared.
    let rig = new_rig(RigOptions {
        env: vec![
            ("DOCUMENT_LINKS_PUBLIC_BASE_URL".to_owned(), String::new()),
            (
                "AUTH_PUBLIC_BASE_URL".to_owned(),
                "https://auth-fallback.example.test".to_owned(),
            ),
        ],
        with_fake_auth: true,
        ..RigOptions::default()
    })
    .await;
    let link = rig
        .links
        .new_link(
            &acme_ctx(),
            Document::new("invoices", INVOICE_KEY),
            "invoice:1",
            LinkOptions::new(),
        )
        .unwrap();
    assert!(
        link.url()
            .starts_with("https://auth-fallback.example.test/document-links/dl_"),
        "expected auth fallback URL prefix, got id {}",
        link.id()
    );
}

#[tokio::test]
async fn custom_path_and_client_prefix_are_enforced() {
    let rig = new_rig(RigOptions {
        env: vec![
            ("DOCUMENT_LINKS_PATH".to_owned(), "/d".to_owned()),
            (
                "DOCUMENT_LINKS_PUBLIC_BASE_URL".to_owned(),
                format!("{BASE_URL}/"),
            ),
        ],
        custom_prefix: Some(Arc::new(|c: &ClientId| format!("tenants/{c}/docs/"))),
        ..RigOptions::default()
    })
    .await;

    let err = rig
        .links
        .new_link(
            &acme_ctx(),
            Document::new("invoices", INVOICE_KEY),
            "r",
            LinkOptions::new(),
        )
        .unwrap_err();
    assert_eq!(err.reason, InvalidLinkReason::KeyOutsideClient);

    rig.put("tenants/acme/docs/a.pdf", "pdf").await;
    let link = rig
        .make_link(
            &acme_ctx(),
            Document::new("invoices", "tenants/acme/docs/a.pdf"),
            "r",
            LinkOptions::new(),
        )
        .await;
    assert!(link.url().starts_with(&format!("{BASE_URL}/d/dl_")));
    let ans = visit(&rig.client, link.url()).await;
    assert_eq!(ans.status, 303);
}

#[tokio::test]
async fn link_created_in_use_case_redirects_to_fresh_signed_url() {
    let rig = new_rig(RigOptions::default()).await;
    rig.put(INVOICE_KEY, "%PDF invoice").await;

    let link = rig
        .make_link(
            &acme_ctx(),
            Document::new("invoices", INVOICE_KEY).with_download_as("invoice-2026-11.pdf"),
            "invoice:inv-1",
            LinkOptions::expires_in(Duration::from_secs(30 * 24 * 3600)),
        )
        .await;

    let expected_prefix = format!("{BASE_URL}/document-links/{}?k=", link.id());
    assert!(link.url().starts_with(&expected_prefix));
    assert_eq!(link.url().len(), expected_prefix.len() + 43);

    let recs = records(&rig.db).await.unwrap();
    assert_eq!(recs.len(), 1);
    let rec = &recs[0];
    assert_eq!(rec.id, link.id());
    assert_eq!(rec.client_id, "acme");
    assert_eq!(rec.store, "invoices");
    assert_eq!(rec.object_key, INVOICE_KEY);
    assert_eq!(rec.download_name.as_deref(), Some("invoice-2026-11.pdf"));
    assert_eq!(rec.reference, "invoice:inv-1");
    assert_eq!(rec.created_at, t0());
    assert_eq!(
        rec.expires_at,
        t0().checked_add(SignedDuration::from_hours(30 * 24))
            .unwrap()
    );
    assert_eq!(rec.max_uses, None);
    assert_eq!(rec.uses, 0);
    assert_eq!(rec.principal_id.as_deref(), Some("usr_ann"));
    assert!(!rec.correlation_id.is_empty());

    // Simulate mail body extraction via testing::find.
    let mail_html = format!(r#"<a href="{}">Download invoice</a>"#, link.url());
    assert_eq!(find(&mail_html), vec![link.url().to_owned()]);

    // Visit after 1 hour: 303 See Other to fresh 1-minute signed URL.
    rig.clock.advance(SignedDuration::from_hours(1));
    let v1 = visit(&rig.client, link.url()).await;
    assert_eq!(v1.status, 303);
    assert!(v1.body.is_empty());
    assert_eq!(v1.header("cache-control"), Some("private, no-store"));
    assert_eq!(v1.header("referrer-policy"), Some("no-referrer"));
    assert_eq!(v1.header("x-robots-tag"), Some("noindex, nofollow"));
    assert_eq!(v1.header("x-content-type-options"), Some("nosniff"));

    let loc1 = v1.location.as_deref().expect("Location header");
    assert!(loc1.starts_with(&format!("{BASE_URL}/object-stores/invoices?")));
    let parsed = Url::parse(loc1).unwrap();
    let exp = parsed
        .query_pairs()
        .find(|(k, _)| k == "exp")
        .map(|(_, v)| v.into_owned())
        .unwrap();
    let want_exp = t0()
        .checked_add(SignedDuration::from_mins(61))
        .unwrap()
        .as_second()
        .to_string();
    assert_eq!(exp, want_exp);

    // Follow redirect to objectroutes and verify download.
    let doc = visit(&rig.client, loc1).await;
    assert_eq!(doc.status, 200);
    assert_eq!(doc.body.as_ref(), b"%PDF invoice");
    assert_eq!(
        doc.headers
            .get(CONTENT_DISPOSITION)
            .and_then(|v| v.to_str().ok()),
        Some(r#"attachment; filename="invoice-2026-11.pdf""#)
    );

    // Second visit 1s later gets a different fresh signed URL.
    rig.clock.advance(SignedDuration::from_secs(1));
    let v2 = visit(&rig.client, link.url()).await;
    assert_eq!(v2.status, 303);
    assert_ne!(v2.location, v1.location);

    let recs = records(&rig.db).await.unwrap();
    assert_eq!(recs[0].uses, 2);
    assert_eq!(
        recs[0].first_used_at,
        Some(t0().checked_add(SignedDuration::from_hours(1)).unwrap())
    );
    assert_eq!(
        recs[0].last_used_at,
        Some(t0().checked_add(SignedDuration::from_secs(3601)).unwrap())
    );

    assert_eq!(
        rig.metric_value("fw_document_links_created_total", &[]),
        1.0
    );
    assert_eq!(
        rig.metric_value(
            "fw_document_links_requests_total",
            &[OUTCOME_REDIRECTED, ""]
        ),
        2.0
    );
}

#[tokio::test]
async fn every_refusal_is_the_one_indistinguishable_404_answer() {
    let gate = Arc::new(TestGate::default());
    let rig = new_rig(RigOptions {
        gate: Some(gate.clone()),
        ..RigOptions::default()
    })
    .await;

    rig.put(INVOICE_KEY, "x").await;
    rig.put("clients/beta/invoices/b.pdf", "x").await;
    let doc = Document::new("invoices", INVOICE_KEY);

    let good = rig
        .make_link(&acme_ctx(), doc.clone(), "invoice:good", LinkOptions::new())
        .await;
    let expired = rig
        .make_link(
            &acme_ctx(),
            doc.clone(),
            "invoice:expired",
            LinkOptions::expires_in(MIN_EXPIRY),
        )
        .await;
    let revoked = rig
        .make_link(
            &acme_ctx(),
            doc.clone(),
            "invoice:revoked",
            LinkOptions::new(),
        )
        .await;
    rig.revoke(&acme_ctx(), Revocation::by_reference("invoice:revoked"))
        .await;

    let used_up = rig
        .make_link(
            &acme_ctx(),
            doc.clone(),
            "invoice:used-up",
            LinkOptions::new().with_max_uses(1),
        )
        .await;
    assert_eq!(visit(&rig.client, used_up.url()).await.status, 303);

    let missing = rig
        .make_link(
            &acme_ctx(),
            Document::new("invoices", "clients/acme/invoices/never-written.pdf"),
            "invoice:missing",
            LinkOptions::new(),
        )
        .await;

    let held = rig
        .make_link(
            &beta_ctx(),
            Document::new("invoices", "clients/beta/invoices/b.pdf"),
            "invoice:held",
            LinkOptions::new(),
        )
        .await;
    gate.hold("beta", true);

    rig.clock.advance(SignedDuration::from_hours(1)); // expired is now at exact expiry

    let secret_of = |u: &str| u.split_once("?k=").unwrap().1.to_owned();
    let base = format!("{BASE_URL}/document-links/");
    let good_sec = secret_of(good.url());
    let exp_sec = secret_of(expired.url());

    let cases: Vec<(&str, String)> = vec![
        ("expired", expired.url().to_owned()),
        ("revoked", revoked.url().to_owned()),
        ("used up", used_up.url().to_owned()),
        ("missing value", missing.url().to_owned()),
        ("client not served", held.url().to_owned()),
        ("unknown id", format!("{base}dl_0000000000000?k={good_sec}")),
        ("wrong secret", format!("{base}{}?k={exp_sec}", good.id())),
        ("no k", format!("{base}{}", good.id())),
        ("k twice", format!("{}&k={good_sec}", good.url())),
        (
            "k too short",
            format!("{base}{}?k={}", good.id(), &good_sec[1..]),
        ),
        (
            "k not canonical",
            format!("{base}{}?k={}_", good.id(), &good_sec[..42]),
        ),
        (
            "id lower case",
            format!("{base}{}?k={good_sec}", good.id().to_ascii_lowercase()),
        ),
        (
            "id not a link's",
            format!("{base}run_{}?k={good_sec}", &good.id()[3..]),
        ),
    ];

    let mut first: Option<Answer> = None;
    for (name, url) in cases {
        let ans = visit(&rig.client, &url).await;
        assert!(
            refused(&ans),
            "{name}: expected uniform 404 refusal, got status={} headers={:?}",
            ans.status,
            ans.headers
        );
        if let Some(ref f) = first {
            assert!(
                alike(f, &ans),
                "{name}: response differs from first refusal"
            );
        } else {
            first = Some(ans);
        }
    }

    // Good link still works, and refused visits did not spend a use on used_up.
    assert_eq!(visit(&rig.client, good.url()).await.status, 303);
    let recs = records(&rig.db).await.unwrap();
    let used_rec = recs.iter().find(|r| r.id == used_up.id()).unwrap();
    assert_eq!(used_rec.uses, 1);

    // Every refusal reason was recorded in metrics on the server.
    for reason in [
        REFUSED_MALFORMED,
        REFUSED_UNKNOWN,
        REFUSED_EXPIRED,
        REFUSED_USED_UP,
        REFUSED_REVOKED,
        REFUSED_NOT_SERVED,
        REFUSED_MISSING,
    ] {
        assert!(
            rig.metric_value(
                "fw_document_links_requests_total",
                &[OUTCOME_REFUSED, reason]
            ) >= 1.0,
            "missing refusal metric for reason {reason}"
        );
    }

    // Re-activating beta allows its link to work again.
    gate.hold("beta", false);
    assert_eq!(visit(&rig.client, held.url()).await.status, 303);
}

#[tokio::test]
async fn other_methods_are_405_before_rate_limit_and_spend_nothing() {
    let rig = new_rig(RigOptions {
        per_hour: Some(1),
        ..RigOptions::default()
    })
    .await;
    rig.put(INVOICE_KEY, "x").await;
    let link = rig
        .make_link(
            &acme_ctx(),
            Document::new("invoices", INVOICE_KEY),
            "invoice:1",
            LinkOptions::new().with_max_uses(1),
        )
        .await;

    for method in [
        Method::HEAD,
        Method::POST,
        Method::PUT,
        Method::PATCH,
        Method::DELETE,
        Method::OPTIONS,
    ] {
        let ans = visit_with(&rig.client, method.clone(), link.url(), HeaderMap::new()).await;
        assert_eq!(ans.status, 405, "{method}");
        assert_eq!(
            ans.headers.get(ALLOW).and_then(|v| v.to_str().ok()),
            Some("GET"),
            "{method}"
        );
        assert_eq!(
            ans.headers.get(CACHE_CONTROL).and_then(|v| v.to_str().ok()),
            Some("private, no-store"),
            "{method}"
        );
        assert_eq!(
            ans.headers
                .get(REFERRER_POLICY)
                .and_then(|v| v.to_str().ok()),
            Some("no-referrer"),
            "{method}"
        );
    }

    let recs = records(&rig.db).await.unwrap();
    assert_eq!(recs[0].uses, 0);

    // Rate-limit budget of 1 was NOT consumed by the 405s, so GET still succeeds.
    assert_eq!(visit(&rig.client, link.url()).await.status, 303);
}

#[tokio::test]
async fn rate_limit_answers_429_before_reading_link() {
    let rig = new_rig(RigOptions {
        per_hour: Some(2),
        ..RigOptions::default()
    })
    .await;
    rig.put(INVOICE_KEY, "x").await;
    let link = rig
        .make_link(
            &acme_ctx(),
            Document::new("invoices", INVOICE_KEY),
            "invoice:1",
            LinkOptions::new(),
        )
        .await;

    for _ in 0..2 {
        assert_eq!(visit(&rig.client, link.url()).await.status, 303);
    }
    let limited = visit(&rig.client, link.url()).await;
    assert_eq!(limited.status, 429);
    assert!(limited.header("retry-after").is_some());
    assert_eq!(limited.header("cache-control"), Some("private, no-store"));
    assert_eq!(limited.header("referrer-policy"), Some("no-referrer"));

    let recs = records(&rig.db).await.unwrap();
    assert_eq!(recs[0].uses, 2);
}

#[tokio::test]
async fn client_gate_failure_answers_503_and_spends_no_use() {
    let gate = Arc::new(TestGate::default());
    let rig = new_rig(RigOptions {
        gate: Some(gate.clone()),
        ..RigOptions::default()
    })
    .await;
    rig.put(INVOICE_KEY, "x").await;
    let link = rig
        .make_link(
            &acme_ctx(),
            Document::new("invoices", INVOICE_KEY),
            "invoice:1",
            LinkOptions::new().with_max_uses(1),
        )
        .await;

    gate.set_failure(Some("registry down"));
    let ans = visit(&rig.client, link.url()).await;
    assert_eq!(ans.status, 503);
    assert_eq!(ans.header("retry-after"), Some("1"));
    assert_eq!(ans.header("cache-control"), Some("private, no-store"));
    assert_eq!(ans.header("referrer-policy"), Some("no-referrer"));
    assert_eq!(records(&rig.db).await.unwrap()[0].uses, 0);
    assert_eq!(
        rig.metric_value("fw_document_links_requests_total", &[OUTCOME_FAILED, ""]),
        1.0
    );

    gate.set_failure(None);
    assert_eq!(visit(&rig.client, link.url()).await.status, 303);
}

#[tokio::test]
async fn concurrent_uses_are_counted_exactly_under_max_uses() {
    let rig = new_rig(RigOptions::default()).await;
    rig.put(INVOICE_KEY, "x").await;
    let link = rig
        .make_link(
            &acme_ctx(),
            Document::new("invoices", INVOICE_KEY),
            "invoice:1",
            LinkOptions::new().with_max_uses(3),
        )
        .await;

    let mut handles = Vec::new();
    for _ in 0..12 {
        let client = rig.client.clone();
        let url = link.url().to_owned();
        handles.push(tokio::spawn(async move { visit(&client, &url).await }));
    }

    let mut redirects = 0usize;
    let mut refusals = 0usize;
    for h in handles {
        let ans = h.await.unwrap();
        match ans.status {
            303 => redirects += 1,
            404 => {
                assert!(refused(&ans));
                refusals += 1;
            }
            other => panic!("unexpected status {other}"),
        }
    }
    assert_eq!(redirects, 3);
    assert_eq!(refusals, 9);
    assert_eq!(records(&rig.db).await.unwrap()[0].uses, 3);
}

#[tokio::test]
async fn expiry_uses_injected_clock_and_defaults_to_30_days() {
    let rig = new_rig(RigOptions::default()).await;
    rig.put(INVOICE_KEY, "x").await;
    let link = rig
        .make_link(
            &acme_ctx(),
            Document::new("invoices", INVOICE_KEY),
            "invoice:1",
            LinkOptions::expires_in(MIN_EXPIRY),
        )
        .await;

    rig.clock.advance(SignedDuration::from_secs(59 * 60 + 59));
    assert_eq!(visit(&rig.client, link.url()).await.status, 303);

    rig.clock.advance(SignedDuration::from_secs(1));
    assert!(refused(&visit(&rig.client, link.url()).await));

    let default_link = rig
        .make_link(
            &acme_ctx(),
            Document::new("invoices", INVOICE_KEY),
            "invoice:2",
            LinkOptions::new(),
        )
        .await;
    let recs = records(&rig.db).await.unwrap();
    let rec = recs.iter().find(|r| r.id == default_link.id()).unwrap();
    let expected = rig
        .clock
        .now()
        .checked_add(SignedDuration::try_from(DEFAULT_EXPIRY).unwrap())
        .unwrap();
    assert_eq!(rec.expires_at, expected);
}

#[tokio::test]
async fn revocation_reaches_only_clients_existing_links() {
    let rig = new_rig(RigOptions::default()).await;
    rig.put(INVOICE_KEY, "x").await;
    rig.put("clients/beta/x.pdf", "x").await;
    let doc = Document::new("invoices", INVOICE_KEY);

    let a1 = rig
        .make_link(&acme_ctx(), doc.clone(), "invoice:1", LinkOptions::new())
        .await;
    let a2 = rig
        .make_link(&acme_ctx(), doc.clone(), "invoice:1", LinkOptions::new())
        .await;
    let other = rig
        .make_link(&acme_ctx(), doc.clone(), "invoice:2", LinkOptions::new())
        .await;
    let b1 = rig
        .make_link(
            &beta_ctx(),
            Document::new("invoices", "clients/beta/x.pdf"),
            "invoice:1",
            LinkOptions::new(),
        )
        .await;

    // Revoke old links under "invoice:1" and issue a fresh one in the SAME plan.
    let fresh_slot: Arc<Mutex<Option<Link>>> = Arc::new(Mutex::new(None));
    let fresh_c = Arc::clone(&fresh_slot);
    let links = rig.links.clone();
    rig.run(&acme_ctx(), move |cx| {
        let rev = links
            .revoke(cx, Revocation::by_reference("invoice:1"))
            .unwrap();
        let fresh = links
            .new_link(cx, doc.clone(), "invoice:1", LinkOptions::new())
            .unwrap();
        let step = fresh.step();
        *fresh_c.lock().unwrap() = Some(fresh);
        Ok(vec![rev, step])
    })
    .await
    .unwrap();
    let fresh = fresh_slot.lock().unwrap().take().unwrap();

    assert!(refused(&visit(&rig.client, a1.url()).await));
    assert!(refused(&visit(&rig.client, a2.url()).await));
    assert_eq!(visit(&rig.client, other.url()).await.status, 303);
    assert_eq!(visit(&rig.client, b1.url()).await.status, 303);
    assert_eq!(visit(&rig.client, fresh.url()).await.status, 303);

    let recs = records(&rig.db).await.unwrap();
    for id in [a1.id(), a2.id()] {
        let rec = recs.iter().find(|r| r.id == id).unwrap();
        assert!(rec.revoked_at.is_some());
        assert!(rec.revoked_correlation_id.is_some());
    }
    assert_eq!(
        rig.metric_value("fw_document_links_revoked_total", &[]),
        2.0
    );

    // Beta revoking acme's link by id does nothing.
    rig.revoke(&beta_ctx(), Revocation::by_id(other.id())).await;
    assert_eq!(visit(&rig.client, other.url()).await.status, 303);

    // Acme revoking by id revokes it; revoking again or nonexistent is a no-op.
    rig.revoke(&acme_ctx(), Revocation::by_id(other.id())).await;
    rig.revoke(&acme_ctx(), Revocation::by_id(other.id())).await;
    rig.revoke(&acme_ctx(), Revocation::by_reference("invoice:none"))
        .await;
    assert!(refused(&visit(&rig.client, other.url()).await));
    assert_eq!(
        rig.metric_value("fw_document_links_revoked_total", &[]),
        3.0
    );

    // Validation refusals on revoke.
    let platform = Context::new(ClientId::platform());
    let revoke_cases = [
        (
            &platform,
            Revocation::by_reference("x"),
            InvalidLinkReason::NoClient,
        ),
        (
            &acme_ctx(),
            Revocation::by_id("dl_nope"),
            InvalidLinkReason::InvalidId,
        ),
        (
            &acme_ctx(),
            Revocation::by_id(format!("run_{}", &a1.id()[3..])),
            InvalidLinkReason::InvalidId,
        ),
        (
            &acme_ctx(),
            Revocation::by_reference("bad\nref"),
            InvalidLinkReason::InvalidReference,
        ),
        (
            &acme_ctx(),
            Revocation::by_reference("é".repeat(256)),
            InvalidLinkReason::InvalidReference,
        ),
    ];
    for (cx, which, want) in revoke_cases {
        let err = rig.links.revoke(cx, which).unwrap_err();
        assert_eq!(err.reason, want);
    }
}

#[tokio::test]
async fn new_link_validation_refuses_and_never_leaks_value() {
    let rig = new_rig(RigOptions::default()).await;
    let good = Document::new("invoices", INVOICE_KEY);
    let c1 = Context::new(ClientId::new("c1").unwrap());
    let platform = Context::new(ClientId::platform());

    let cases: Vec<(
        &str,
        Context,
        Document,
        String,
        LinkOptions,
        InvalidLinkReason,
    )> = vec![
        (
            "platform client",
            platform,
            Document::new("invoices", "clients/_platform/x"),
            "r".to_owned(),
            LinkOptions::new(),
            InvalidLinkReason::NoClient,
        ),
        (
            "unknown store",
            acme_ctx(),
            Document::new("secret-store-name", INVOICE_KEY),
            "r".to_owned(),
            LinkOptions::new(),
            InvalidLinkReason::UnknownStore,
        ),
        (
            "cannot sign",
            acme_ctx(),
            Document::new("plain", INVOICE_KEY),
            "r".to_owned(),
            LinkOptions::new(),
            InvalidLinkReason::CannotSign,
        ),
        (
            "invalid key",
            acme_ctx(),
            Document::new("invoices", "clients/acme/../x"),
            "r".to_owned(),
            LinkOptions::new(),
            InvalidLinkReason::InvalidKey,
        ),
        (
            "another client's key",
            acme_ctx(),
            Document::new("invoices", "clients/beta/x.pdf"),
            "r".to_owned(),
            LinkOptions::new(),
            InvalidLinkReason::KeyOutsideClient,
        ),
        (
            "longer client id prefix boundary",
            c1,
            Document::new("invoices", "clients/c10/x.pdf"),
            "r".to_owned(),
            LinkOptions::new(),
            InvalidLinkReason::KeyOutsideClient,
        ),
        (
            "invalid download name",
            acme_ctx(),
            Document::new("invoices", INVOICE_KEY).with_download_as("a/b.pdf"),
            "r".to_owned(),
            LinkOptions::new(),
            InvalidLinkReason::InvalidDownloadName,
        ),
        (
            "empty reference",
            acme_ctx(),
            good.clone(),
            String::new(),
            LinkOptions::new(),
            InvalidLinkReason::InvalidReference,
        ),
        (
            "control in reference",
            acme_ctx(),
            good.clone(),
            "invoice:\x01".to_owned(),
            LinkOptions::new(),
            InvalidLinkReason::InvalidReference,
        ),
        (
            "reference too long",
            acme_ctx(),
            good.clone(),
            "x".repeat(256),
            LinkOptions::new(),
            InvalidLinkReason::InvalidReference,
        ),
        (
            "expiry too short",
            acme_ctx(),
            good.clone(),
            "r".to_owned(),
            LinkOptions::expires_in(Duration::from_secs(59 * 60)),
            InvalidLinkReason::InvalidExpiry,
        ),
        (
            "expiry too long",
            acme_ctx(),
            good.clone(),
            "r".to_owned(),
            LinkOptions::expires_in(Duration::from_secs(91 * 24 * 3600)),
            InvalidLinkReason::InvalidExpiry,
        ),
        (
            "expiry zero",
            acme_ctx(),
            good.clone(),
            "r".to_owned(),
            LinkOptions::expires_in(Duration::ZERO),
            InvalidLinkReason::InvalidExpiry,
        ),
        (
            "max_uses zero",
            acme_ctx(),
            good.clone(),
            "r".to_owned(),
            LinkOptions::new().with_max_uses(0),
            InvalidLinkReason::InvalidMaxUses,
        ),
        (
            "max_uses negative",
            acme_ctx(),
            good.clone(),
            "r".to_owned(),
            LinkOptions::new().with_max_uses(-1),
            InvalidLinkReason::InvalidMaxUses,
        ),
        (
            "max_uses over limit",
            acme_ctx(),
            good.clone(),
            "r".to_owned(),
            LinkOptions::new().with_max_uses(MAX_USES_LIMIT + 1),
            InvalidLinkReason::InvalidMaxUses,
        ),
    ];

    for (name, cx, doc, reference, opts, want) in cases {
        let err = rig
            .links
            .new_link(&cx, doc, &reference, opts)
            .expect_err(name);
        assert_eq!(err.reason, want, "{name}");
        let msg = err.to_string();
        assert!(
            !msg.contains("secret-store-name")
                && !msg.contains("clients/")
                && !msg.contains("invoice:"),
            "{name}: error leaked value: {msg}"
        );
    }

    // Exact bounds are accepted, including 255 multi-byte code points.
    let ref_255 = "é".repeat(255);
    for opts in [
        LinkOptions::expires_in(MIN_EXPIRY).with_max_uses(1),
        LinkOptions::expires_in(MAX_EXPIRY).with_max_uses(MAX_USES_LIMIT),
    ] {
        rig.links
            .new_link(&acme_ctx(), good.clone(), &ref_255, opts)
            .expect("boundary options must succeed");
    }
}

#[tokio::test]
async fn link_prints_redacted_in_display_and_debug() {
    let rig = new_rig(RigOptions::default()).await;
    let link = rig
        .links
        .new_link(
            &acme_ctx(),
            Document::new("invoices", INVOICE_KEY),
            "invoice:1",
            LinkOptions::new(),
        )
        .unwrap();

    let secret = link.url().split_once("?k=").unwrap().1;
    let want = format!("[document link {}]", link.id());

    let display = format!("{link}");
    let debug = format!("{link:?}");
    let pretty_debug = format!("{link:#?}");

    for rendered in [display, debug, pretty_debug] {
        assert_eq!(rendered, want);
        assert!(!rendered.contains(secret));
        assert!(!rendered.contains("?k="));
    }
}

#[tokio::test]
async fn write_uses_callers_transaction_and_refuses_foreign_link() {
    let rig = new_rig(RigOptions::default()).await;
    rig.put(INVOICE_KEY, "x").await;
    let link = rig
        .links
        .new_link(
            &acme_ctx(),
            Document::new("invoices", INVOICE_KEY),
            "invoice:1",
            LinkOptions::new(),
        )
        .unwrap();

    // Rolled back transaction leaves no row.
    {
        let mut tx = rig.db.begin_read_committed().await.unwrap();
        rig.links.write(&mut tx, &link).await.unwrap();
        tx.rollback().await.unwrap();
    }
    assert!(records(&rig.db).await.unwrap().is_empty());

    // Committed transaction makes link usable.
    {
        let mut tx = rig.db.begin_read_committed().await.unwrap();
        rig.links.write(&mut tx, &link).await.unwrap();
        tx.commit().await.unwrap();
    }
    assert_eq!(visit(&rig.client, link.url()).await.status, 303);

    // A link created by another Links instance is refused.
    let other_rig = new_rig(RigOptions::default()).await;
    let mut tx = other_rig.db.begin_read_committed().await.unwrap();
    let err = other_rig.links.write(&mut tx, &link).await.unwrap_err();
    assert!(matches!(err, WriteLinkError::ForeignLink));
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn custom_refusal_page_varies_by_language_only() {
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen_c = Arc::clone(&seen);
    let af_page = b"<p>Hierdie skakel is nie geldig nie.</p>".to_vec();
    let af_c = af_page.clone();

    let rig = new_rig(RigOptions {
        refusal_page: Some(Arc::new(move |lang: &str| {
            seen_c.lock().unwrap().push(lang.to_owned());
            if lang.starts_with("af") {
                af_c.clone()
            } else {
                Vec::new()
            }
        })),
        ..RigOptions::default()
    })
    .await;

    let link = rig
        .make_link(
            &acme_ctx(),
            Document::new("invoices", INVOICE_KEY),
            "invoice:1",
            LinkOptions::expires_in(MIN_EXPIRY),
        )
        .await;
    rig.clock.advance(SignedDuration::from_hours(1));

    let mut af_headers = HeaderMap::new();
    af_headers.insert(ACCEPT_LANGUAGE, HeaderValue::from_static("af-ZA,en;q=0.8"));
    let af = visit_with(&rig.client, Method::GET, link.url(), af_headers).await;
    assert!(refused_with(&af, &af_page));

    let mut en_headers = HeaderMap::new();
    en_headers.insert(ACCEPT_LANGUAGE, HeaderValue::from_static("en"));
    let en = visit_with(&rig.client, Method::GET, link.url(), en_headers).await;
    assert!(refused(&en));
    assert_eq!(en.body.as_ref(), default_refusal_page().as_slice());

    let seen_langs = seen.lock().unwrap().clone();
    assert_eq!(seen_langs, vec!["af-za".to_owned(), "en".to_owned()]);
}

#[tokio::test]
async fn axum_router_serves_redirects_refusals_and_405() {
    let rig = new_rig(RigOptions::default()).await;
    rig.put(INVOICE_KEY, "pdf-bytes").await;
    let link = rig
        .make_link(
            &acme_ctx(),
            Document::new("invoices", INVOICE_KEY),
            "invoice:1",
            LinkOptions::new(),
        )
        .await;

    let router = rig.links.axum_router();
    let parsed = Url::parse(link.url()).unwrap();
    let uri = format!("{}?{}", parsed.path(), parsed.query().unwrap());

    let resp = router
        .clone()
        .oneshot(
            HttpRequest::builder()
                .method("GET")
                .uri(&uri)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), 303);
    assert_eq!(
        resp.headers()
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("private, no-store")
    );
    assert_eq!(
        resp.headers()
            .get(REFERRER_POLICY)
            .and_then(|v| v.to_str().ok()),
        Some("no-referrer")
    );

    let head = router
        .clone()
        .oneshot(
            HttpRequest::builder()
                .method("HEAD")
                .uri(&uri)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(head.status(), 405);
    assert_eq!(
        head.headers().get(ALLOW).and_then(|v| v.to_str().ok()),
        Some("GET")
    );

    let bad = router
        .oneshot(
            HttpRequest::builder()
                .method("GET")
                .uri("/document-links/dl_0000000000000?k=bad")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad.status(), 404);
}

#[tokio::test]
async fn retried_attempt_makes_new_link_and_only_committed_one_works() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let rig = new_rig(RigOptions::default()).await;
    rig.put(INVOICE_KEY, "x").await;

    let attempts = Arc::new(AtomicUsize::new(0));
    let made: Arc<Mutex<Vec<Link>>> = Arc::new(Mutex::new(Vec::new()));
    let attempts_c = Arc::clone(&attempts);
    let made_c = Arc::clone(&made);
    let links = rig.links.clone();

    rig.run_with_policy(
        &acme_ctx(),
        ConflictPolicy::retry(3, Duration::from_millis(1)),
        move |cx| {
            let n = attempts_c.fetch_add(1, Ordering::Relaxed) + 1;
            let link = links
                .new_link(
                    cx,
                    Document::new("invoices", INVOICE_KEY),
                    "invoice:1",
                    LinkOptions::new(),
                )
                .unwrap();
            let step = link.step();
            made_c.lock().unwrap().push(link);
            let mut steps = vec![step];
            if n == 1 {
                // Simulate a serialization failure (SQLSTATE 40001) so attempt 1 rolls back and retries.
                steps.push(ModuleStep::statement(cx, |tx| {
                    Box::pin(async move {
                        sqlx::query("DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '40001'; END $$")
                            .execute(tx.conn())
                            .await
                            .map_err(UseCaseError::from)?;
                        Ok(())
                    })
                }));
            }
            Ok(steps)
        },
    )
    .await
    .unwrap();

    let links_made = made.lock().unwrap().clone();
    assert_eq!(links_made.len(), 2);
    assert_ne!(links_made[0].id(), links_made[1].id());
    assert_ne!(links_made[0].url(), links_made[1].url());

    // Discarded attempt's link is refused; committed attempt's link works.
    assert!(refused(&visit(&rig.client, links_made[0].url()).await));
    assert_eq!(visit(&rig.client, links_made[1].url()).await.status, 303);
    assert_eq!(
        rig.metric_value("fw_document_links_created_total", &[]),
        1.0
    );
}
