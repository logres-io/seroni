//! Application assembly: module declarations, settings, the definitions the platform is told
//! (event types and roles), the receivers, auth, admin, UI views, HTTP router, and CLI commands
//! (`serve`, `openapi`, `sync`).

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::net::SocketAddr;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use jiff::Timestamp;
use seroni_admin::{AdminRegistry, AdminRuntime, AdminSection, register_config_section};
use seroni_auth::openapi::{auth_security_schemes, get_auth_session_spec, logout_spec};
use seroni_auth::{
    AuthConfig, AuthService, MemorySessionStore, PermissionMapper, PlatformJwks,
    PostgresSessionStore, Principal, SessionStore,
};
use seroni_core::config::{Optional, Present, SettingHandle};
use seroni_core::{
    AppBuilder, AppName, ApplicationCode, Boot, DeclarationCommand, Declarations, Module, ModuleId,
    Problem, Secret, StartupError,
};
use seroni_db::{DatabaseDeclared, DatabaseModule, Databases, Db};
use seroni_http::openapi::{OpenApiInfo, OpenApiInput, emit};
use seroni_http::{Dispatcher, DispatcherConfig, Router};
use seroni_logres::{
    Catalog, CatalogConfig, Definitions, JobTargetConfig, PlatformClient, PlatformConfig,
    ReceiverConfig, Receivers, RoleDef, SignatureGate, SyncCommand,
};
use seroni_ui::kit::appshell::{AppShellProps, Brand, NavGroup, NavItem};
use seroni_ui::{Assets, Views, ViewsConfig};
use seroni_usecase::{DomainEvent, Events, OutboxModule, UseCases};
use tokio::net::TcpListener;

use crate::sample_items as domain;

/// The application code on the Logres platform.
pub const APPLICATION_CODE: &str = "sample-app";

/// Default local HTTP port.
pub const DEFAULT_PORT: u16 = 18091;

/// Path prefix of the receivers: the platform delivers to `{RECEIVERS_PATH}/dispatch/{endpoint}`.
pub const RECEIVERS_PATH: &str = "/fc";

/// Configuration settings declared by this service.
pub mod service_settings {
    use seroni_core::Secret;
    use seroni_core::config::{Key, Optional, Present, Setting};

    use super::{APPLICATION_CODE, DEFAULT_PORT};

    /// HTTP listening port (`HTTP_PORT`).
    pub const HTTP_PORT: Setting<u16, Present> =
        Setting::new(Key::of("http.port"), "Local HTTP port.").default(DEFAULT_PORT);

    /// OIDC issuer URL (`AUTH_ISSUER`).
    pub const AUTH_ISSUER: Setting<String, Present> =
        Setting::new(Key::of("auth.issuer"), "Platform OIDC issuer URL.")
            .default("http://localhost:8080");

    /// Public OIDC login client id (`AUTH_CLIENT_ID`).
    pub const AUTH_CLIENT_ID: Setting<String, Present> = Setting::new(
        Key::of("auth.client-id"),
        "Public OIDC client id for browser login.",
    )
    .default("sample-app-web");

    /// Public base URL of this application (`AUTH_PUBLIC_BASE_URL`).
    pub const AUTH_PUBLIC_BASE_URL: Setting<String, Present> = Setting::new(
        Key::of("auth.public-base-url"),
        "Public base URL for OIDC callbacks.",
    )
    .default("http://localhost:18091");

    /// Whether the Logres platform client is enabled (`LOGRES_ENABLED`).
    pub const FC_ENABLED: Setting<bool, Present> = Setting::new(
        Key::of("logres.enabled"),
        "Enable the Logres platform integration.",
    )
    .default(false)
    .with_legacy_keys(&[Key::of("flowcatalyst.enabled")]);

    /// Application code on the platform (`LOGRES_APPLICATION`).
    pub const FC_APPLICATION: Setting<String, Present> = Setting::new(
        Key::of("logres.application"),
        "Application code on the Logres platform.",
    )
    .default(APPLICATION_CODE)
    .with_legacy_keys(&[Key::of("flowcatalyst.application")]);

    /// Platform base URL (`LOGRES_BASE_URL`).
    pub const FC_BASE_URL: Setting<String, Present> =
        Setting::new(Key::of("logres.base-url"), "Logres platform base URL.")
            .default("http://localhost:8080")
            .with_legacy_keys(&[Key::of("flowcatalyst.base-url")]);

    /// Service account client id (`LOGRES_CLIENT_ID`).
    pub const FC_CLIENT_ID: Setting<String, Present> = Setting::new(
        Key::of("logres.client-id"),
        "Service account OAuth2 client id.",
    )
    .default("")
    .with_legacy_keys(&[Key::of("flowcatalyst.client-id")]);

    /// Service account client secret (`LOGRES_CLIENT_SECRET`).
    pub const FC_CLIENT_SECRET: Setting<Secret, Optional> = Setting::new(
        Key::of("logres.client-secret"),
        "Service account OAuth2 client secret.",
    )
    .with_legacy_keys(&[Key::of("flowcatalyst.client-secret")]);

    /// Public base URL for platform webhook deliveries (`LOGRES_SUBSCRIPTION_TARGET_BASE_URL`).
    pub const FC_TARGET_BASE_URL: Setting<String, Present> = Setting::new(
        Key::of("logres.subscription-target-base-url"),
        "Public base URL for Logres dispatch targets.",
    )
    .default("http://localhost:18091")
    .with_legacy_keys(&[Key::of("flowcatalyst.subscription-target-base-url")]);

    /// Whether the receivers' routes are mounted when the platform is on
    /// (`LOGRES_RECEIVERS_ENABLED`).
    pub const FC_RECEIVERS_ENABLED: Setting<bool, Present> = Setting::new(
        Key::of("logres.receivers.enabled"),
        "Mount the receivers' routes when logres.enabled is true.",
    )
    .default(true)
    .with_legacy_keys(&[Key::of("flowcatalyst.receivers.enabled")]);

    /// HMAC signing secret for webhook deliveries (`LOGRES_RECEIVERS_SIGNING_SECRET`).
    pub const FC_SIGNING_SECRET: Setting<Secret, Optional> = Setting::new(
        Key::of("logres.receivers.signing-secret"),
        "HMAC signing secret for Logres deliveries.",
    )
    .with_legacy_keys(&[Key::of("flowcatalyst.receivers.signing-secret")]);

    /// Optional bearer token for webhook deliveries (`LOGRES_RECEIVERS_BEARER_TOKEN`).
    pub const FC_BEARER_TOKEN: Setting<Secret, Optional> = Setting::new(
        Key::of("logres.receivers.bearer-token"),
        "Optional bearer token for Logres deliveries.",
    )
    .with_legacy_keys(&[Key::of("flowcatalyst.receivers.bearer-token")]);
}

/// Handles for this service's declared settings.
#[derive(Clone, Copy)]
pub struct ServiceSettingsDeclared {
    /// `http.port`.
    pub http_port: SettingHandle<u16, Present>,
    /// `auth.issuer`.
    pub auth_issuer: SettingHandle<String, Present>,
    /// `auth.client-id`.
    pub auth_client_id: SettingHandle<String, Present>,
    /// `auth.public-base-url`.
    pub auth_public_base_url: SettingHandle<String, Present>,
    /// `logres.enabled`.
    pub fc_enabled: SettingHandle<bool, Present>,
    /// `logres.application`.
    pub fc_application: SettingHandle<String, Present>,
    /// `logres.base-url`.
    pub fc_base_url: SettingHandle<String, Present>,
    /// `logres.client-id`.
    pub fc_client_id: SettingHandle<String, Present>,
    /// `logres.client-secret`.
    pub fc_client_secret: SettingHandle<Secret, Optional>,
    /// `logres.subscription-target-base-url`.
    pub fc_target_base_url: SettingHandle<String, Present>,
    /// `logres.receivers.enabled`.
    pub fc_receivers_enabled: SettingHandle<bool, Present>,
    /// `logres.receivers.signing-secret`.
    pub fc_signing_secret: SettingHandle<Secret, Optional>,
    /// `logres.receivers.bearer-token`.
    pub fc_bearer_token: SettingHandle<Secret, Optional>,
}

/// Declares the service's HTTP, auth and Logres settings, auth session migrations, and the
/// `openapi` declaration-phase command.
#[derive(Debug, Default, Clone, Copy)]
pub struct ServiceConfigModule;

impl Module for ServiceConfigModule {
    type Declared = ServiceSettingsDeclared;

    fn id(&self) -> ModuleId {
        ModuleId::of("service-config")
    }

    fn declare(self, d: &mut Declarations<'_>) -> Self::Declared {
        d.claim_component("http");
        d.claim_component("auth");
        d.claim_component("logres");
        d.claim_legacy_component("flowcatalyst");
        d.migrations(seroni_auth::migration_set());
        d.declaration_command(OpenApiCommand);
        ServiceSettingsDeclared {
            http_port: d.setting(service_settings::HTTP_PORT),
            auth_issuer: d.setting(service_settings::AUTH_ISSUER),
            auth_client_id: d.setting(service_settings::AUTH_CLIENT_ID),
            auth_public_base_url: d.setting(service_settings::AUTH_PUBLIC_BASE_URL),
            fc_enabled: d.setting(service_settings::FC_ENABLED),
            fc_application: d.setting(service_settings::FC_APPLICATION),
            fc_base_url: d.setting(service_settings::FC_BASE_URL),
            fc_client_id: d.setting(service_settings::FC_CLIENT_ID),
            fc_client_secret: d.setting(service_settings::FC_CLIENT_SECRET),
            fc_target_base_url: d.setting(service_settings::FC_TARGET_BASE_URL),
            fc_receivers_enabled: d.setting(service_settings::FC_RECEIVERS_ENABLED),
            fc_signing_secret: d.setting(service_settings::FC_SIGNING_SECRET),
            fc_bearer_token: d.setting(service_settings::FC_BEARER_TOKEN),
        }
    }
}

/// Declaration-phase `openapi` command (runs with no database or network).
struct OpenApiCommand;

impl DeclarationCommand for OpenApiCommand {
    fn name(&self) -> &'static str {
        "openapi"
    }

    fn run(&self, _args: Vec<String>, out: &mut dyn Write) -> ExitCode {
        match openapi_json() {
            Ok(doc) => {
                if write!(out, "{doc}").is_err() {
                    return ExitCode::FAILURE;
                }
                ExitCode::SUCCESS
            }
            Err(err) => {
                writeln!(std::io::stderr(), "openapi: {err}").ok();
                ExitCode::FAILURE
            }
        }
    }
}

/// Declared module handles collected before configuration loads.
#[derive(Clone, Copy)]
pub struct Declared {
    /// Database module handle.
    pub database: DatabaseDeclared,
    /// Service settings handle.
    pub settings: ServiceSettingsDeclared,
}

/// Declares all modules of this service onto `app`.
pub fn declare(app: &mut AppBuilder) -> Declared {
    let database = app.module(DatabaseModule);
    app.module(OutboxModule);
    app.module(domain::SampleItemsModule);
    let settings = app.module(ServiceConfigModule);
    Declared { database, settings }
}

/// Creates a new [`AppBuilder`] for this service with all modules declared.
#[must_use]
pub fn new_app() -> (AppBuilder, Declared) {
    let mut app = AppBuilder::new(AppName::of(APPLICATION_CODE));
    let declared = declare(&mut app);
    (app, declared)
}

/// The roles of the application's own. Each is written once: `sync` declares it to the platform
/// (as `sample-app:<name>`), and the sign-in maps a person's roles to the permissions here, so
/// the two cannot drift apart. The administrator's role, `admin`, is not in this list: it is made
/// from the admin sections ([`definitions`]) and grants each of their permissions, never a
/// wildcard.
#[must_use]
pub fn roles() -> Vec<RoleDef> {
    vec![
        RoleDef::new("viewer", [domain::READ_PERMISSION])
            .with_display_name("Viewer")
            .with_description("Reads the sample items.")
            .with_client_managed(),
        RoleDef::new(
            "editor",
            [domain::READ_PERMISSION, domain::MANAGE_PERMISSION],
        )
        .with_display_name("Editor")
        .with_description("Opens and closes sample items.")
        .with_client_managed(),
    ]
}

/// What the platform is told about this application, in code: the event types the use cases
/// write (so the platform accepts them and another service can subscribe), the roles, and the
/// permissions and the `admin` role of the admin sections. `sync` sends them at deploy time. The
/// review timer needs no subscription: a job without one is signed by the application's service
/// account.
#[must_use]
pub fn definitions(admin_sections: &[AdminSection]) -> Definitions {
    let mut defs = Definitions::new();
    defs.module("sample-items")
        .event_type(
            domain::SampleItemOpened::TYPE.as_str(),
            "Sample item opened",
            "A sample item was opened.",
        )
        .event_type(
            domain::SampleItemClosed::TYPE.as_str(),
            "Sample item closed",
            "A sample item was closed.",
        )
        .event_type(
            domain::SampleItemFlagged::TYPE.as_str(),
            "Sample item flagged",
            "A sample item was still open when its review was due.",
        );
    let mut own_roles = defs.module("roles");
    for role in roles() {
        own_roles = own_roles.role(role);
    }
    // After the application's own roles: it adds the sections' permissions and the role `admin`.
    defs.admin_definitions(admin_sections);
    defs
}

/// Maps a person's platform roles (`sample-app:<name>`) to the permissions the catalog's roles
/// grant, beside the scopes the sign-in carries.
#[must_use]
pub fn permission_mapper(catalog: &Catalog) -> PermissionMapper {
    let table: BTreeMap<String, Vec<String>> = catalog
        .roles()
        .iter()
        .map(|role| {
            (
                format!("{}:{}", catalog.application().as_str(), role.name),
                role.permissions.clone(),
            )
        })
        .collect();
    Arc::new(move |principal: &Principal| {
        let mut perms: BTreeSet<String> = principal.scopes.iter().cloned().collect();
        for role in &principal.roles {
            if let Some(granted) = table.get(role) {
                perms.extend(granted.iter().cloned());
            }
        }
        perms.into_iter().collect()
    })
}

/// Builds the server-rendered UI [`Views`] renderer with the application shell.
///
/// # Errors
///
/// Returns an error if view configuration fails validation.
pub fn build_views(plain_http_cookies: bool) -> Result<Arc<Views>, String> {
    let assets = Arc::new(Assets::load());
    let mut cfg = ViewsConfig {
        title_suffix: " - Sample Title".to_owned(),
        login_path: Some("/auth/login".to_owned()),
        plain_http_cookies,
        ..ViewsConfig::default()
    };
    cfg = cfg.with_shell(|_headers| AppShellProps {
        logo_href: "/sample-items".to_owned(),
        nav: vec![NavGroup {
            label: String::new(),
            key: String::new(),
            icon: String::new(),
            items: vec![NavItem {
                label: "Sample items".to_owned(),
                href: "/sample-items".to_owned(),
                icon: "layers".to_owned(),
                current: true,
            }],
        }],
        brand: Brand {
            name: "Sample Title".to_owned(),
            ..Brand::default()
        },
        ..AppShellProps::default()
    });
    Views::new(assets, cfg)
        .map(Arc::new)
        .map_err(|e| e.to_string())
}

/// Emits the deterministic OpenAPI 3.1 document for all declared operations of this service.
///
/// # Errors
///
/// Returns an error if OpenAPI validation or serialization fails.
pub fn openapi_json() -> Result<String, String> {
    let app_code = ApplicationCode::try_from(APPLICATION_CODE).map_err(|e| e.to_string())?;
    let health = Arc::new(seroni_core::health::Health::new(
        Duration::from_secs(2),
        Vec::new(),
        Vec::new(),
    ));
    let runtime = AdminRuntime {
        application: app_code,
        framework: Some("flowcatalyst-rust".to_owned()),
        environment: "local".to_owned(),
        started_at: Timestamp::UNIX_EPOCH,
        health,
    };
    let admin = AdminRegistry::new(runtime, false);
    register_config_section(&admin, Arc::new(Vec::new()), false);
    admin.section(domain::admin_section(None));

    let mut ops = domain::api_operations();
    for sec in admin.sections() {
        for op in sec.operations {
            ops.push(op.spec);
        }
    }
    ops.push(get_auth_session_spec());
    ops.push(logout_spec());

    let bytes = emit(OpenApiInput {
        info: Some(OpenApiInfo::new(APPLICATION_CODE, "1")),
        operations: ops,
        security: auth_security_schemes(false),
        problems: Vec::new(),
        operations_only: false,
    })
    .map_err(|errs| errs.join("; "))?;
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

/// Running services constructed during [`build`].
#[derive(Clone)]
pub struct AppServices {
    /// Connected databases.
    pub databases: Databases,
    /// Default database handle.
    pub db: Db,
    /// Use-case runner.
    pub use_cases: UseCases,
    /// `SampleItem` use cases.
    pub sample_items: domain::SampleItemUseCases,
    /// Compiled HTTP dispatcher.
    pub dispatcher: Dispatcher,
    /// Server-rendered UI views.
    pub views: Arc<Views>,
    /// Logres platform client.
    pub platform: Arc<PlatformClient>,
    /// The receivers of the platform's deliveries.
    pub receivers: Arc<Receivers>,
    /// The validated definitions `sync` sends.
    pub catalog: Catalog,
    /// Configured HTTP port.
    pub port: u16,
}

/// Builds every service in linear order, registers the HTTP server lifecycle action and the
/// `sync` command on `boot`, and returns [`AppServices`].
///
/// # Errors
///
/// Returns [`StartupError`] on any database, platform, auth, admin, UI, or routing configuration
/// error.
pub async fn build(boot: &mut Boot, declared: &Declared) -> Result<AppServices, StartupError> {
    let dbs = Databases::connect(boot, &declared.database).await?;
    dbs.migrate(boot).await?;
    let db = dbs.require_default("app")?.clone();

    let cfg = boot.config();
    let port = cfg.get(declared.settings.http_port);
    let env_name = cfg.environment().to_owned();
    let allow_plain_http = env_name == "local" || env_name == "test";

    let app_code = ApplicationCode::try_from(cfg.get(declared.settings.fc_application).as_str())
        .map_err(|e| startup_problem("logres.application", e.to_string()))?;

    let platform_cfg = PlatformConfig {
        enabled: cfg.get(declared.settings.fc_enabled),
        base_url: cfg.get(declared.settings.fc_base_url),
        application: app_code.clone(),
        client_id: cfg.get(declared.settings.fc_client_id),
        client_secret: cfg.find(declared.settings.fc_client_secret),
        static_token: None,
        static_service_principal: None,
        timeout: Duration::from_secs(10),
    };
    let platform = Arc::new(
        PlatformClient::new(platform_cfg, boot.clock())
            .map_err(|e| startup_problem("flowcatalyst", e.to_string()))?,
    );

    // The receivers of the platform's deliveries. A delivery is refused unless it is signed with
    // logres.receivers.signing-secret, and its handler runs as the application's service
    // principal, which the platform client reads from its own token.
    let target_base_url = cfg.get(declared.settings.fc_target_base_url);
    let receivers = Arc::new(Receivers::new(ReceiverConfig {
        prefix: RECEIVERS_PATH.to_owned(),
        subscription_target_base_url: Some(target_base_url.clone()),
        application: app_code.clone(),
        gate: SignatureGate::new(
            cfg.find(declared.settings.fc_signing_secret),
            cfg.find(declared.settings.fc_bearer_token),
            true,
            boot.clock(),
        ),
        principal: Receivers::principal_from_client(Arc::clone(&platform)),
        dispatch_timeout: Duration::from_secs(25),
        job_default_timeout: Duration::from_secs(300),
        job_lock_lease: Duration::from_secs(30),
        completion_retry_delay: Duration::from_millis(100),
        lock: None,
        completion_reporter: None,
    }));
    let serve_receivers = platform.enabled() && cfg.get(declared.settings.fc_receivers_enabled);

    // The use cases. The review timer's target is this service's own review endpoint, asked for
    // once here and handed to the use case as a value.
    let use_cases = UseCases::build(boot, &dbs)?;
    let events = Events::new(boot.clock(), boot.ids().clone());
    let review = domain::Review {
        after: domain::REVIEW_AFTER,
        target: receivers
            .dispatch_target(domain::REVIEW_ENDPOINT)
            .map_err(|e| startup_problem("logres.subscription-target-base-url", e))?,
    };
    let ids = boot.ids().clone();
    let sample_items = domain::SampleItemUseCases::new(ids, boot.clock(), events, review);

    // The admin area, then the definitions: the catalog needs the sections, for the `admin` role
    // and to refuse a client-managed role that would grant an operators-only permission.
    let admin_runtime = AdminRuntime {
        application: app_code.clone(),
        framework: Some("flowcatalyst-rust".to_owned()),
        environment: env_name.clone(),
        started_at: boot.clock().now(),
        health: Arc::new(boot.health().clone()),
    };
    let admin = AdminRegistry::new(admin_runtime, false);
    register_config_section(&admin, Arc::new(cfg.statuses().to_vec()), allow_plain_http);
    admin.section(domain::admin_section(Some(db.clone())));
    let admin_sections = admin.sections();
    let catalog = definitions(&admin_sections)
        .catalog(
            &app_code,
            &CatalogConfig {
                targets: JobTargetConfig {
                    subscription_target_base_url: Some(target_base_url),
                    receivers_path: RECEIVERS_PATH.to_owned(),
                    receivers_enabled: serve_receivers,
                    has_scheduled_job_handler: false,
                },
                admin_sections: &admin_sections,
            },
        )
        .map_err(StartupError::new)?;

    let jwks = Arc::new(
        PlatformJwks::new(
            cfg.get(declared.settings.auth_issuer),
            Duration::from_secs(5),
            boot.clock(),
            allow_plain_http,
        )
        .map_err(|e| startup_problem("auth.issuer", e.to_string()))?,
    );
    let sessions: Arc<dyn SessionStore> = if env_name == "test" {
        Arc::new(MemorySessionStore::new(boot.clock()))
    } else {
        Arc::new(PostgresSessionStore::new(db.clone(), boot.clock()))
    };
    let mut auth_cfg = AuthConfig::new(
        cfg.get(declared.settings.auth_client_id),
        cfg.get(declared.settings.auth_public_base_url),
    );
    auth_cfg.secure_cookies = !allow_plain_http;
    auth_cfg.permission_mapper = permission_mapper(&catalog);
    let auth = Arc::new(AuthService::new(auth_cfg, jwks, sessions, boot.clock()));

    let views = build_views(allow_plain_http).map_err(|e| startup_problem("ui", e))?;

    let mut router = Router::new();
    router.openapi_info(APPLICATION_CODE, "1");
    auth.install_resolvers(&mut router);
    auth.mount(&mut router);
    views.register_routes(&mut router);
    domain::mount_routes(
        &mut router,
        Some(db.clone()),
        Some((use_cases.clone(), sample_items.clone())),
        Arc::clone(&views),
    );
    admin.mount(&mut router).map_err(|errs| {
        StartupError::new(
            errs.into_iter()
                .map(|m| Problem::new(Some("admin"), None, m))
                .collect(),
        )
    })?;

    // The review timer's handler, on its own named endpoint. The routes are mounted only with the
    // platform on: without it nothing can sign a delivery or name the service principal.
    domain::register_review(&receivers, &db, &use_cases, &sample_items)
        .map_err(|e| startup_problem("logres.receivers", e))?;
    if serve_receivers {
        receivers.mount(&mut router);
    }

    let dispatcher = router
        .build(DispatcherConfig {
            environment: env_name,
            health: Some(boot.health().clone()),
            metrics: Some(boot.metrics().clone()),
            drain: Some(boot.drain_signal()),
            unavailability: Some(boot.unavailability().clone()),
            ..DispatcherConfig::default()
        })
        .map_err(|errs| {
            StartupError::new(
                errs.into_iter()
                    .map(|m| Problem::new(Some("http"), None, m))
                    .collect(),
            )
        })?;

    // Start the HTTP listener when serving (skipped for CLI commands like `sync`).
    let serve_dispatcher = dispatcher.clone();
    let drain = boot.drain_signal();
    boot.on_started("http-server", move || async move {
        let addr = SocketAddr::from(([0, 0, 0, 0], port));
        let listener = TcpListener::bind(addr)
            .await
            .map_err(|e| startup_problem("http.port", format!("cannot bind {addr}: {e}")))?;
        tracing::info!(%addr, "listening");
        tokio::spawn(async move {
            if let Err(err) = serve_dispatcher.serve(listener, drain).await {
                tracing::error!(error = %err, "HTTP server exited with error");
            }
        });
        Ok(())
    });

    // `sync` (and `sync --dry-run`) sends the definitions; every deploy runs it.
    boot.command(SyncCommand::new(Arc::clone(&platform), catalog.clone()));

    Ok(AppServices {
        databases: dbs,
        db,
        use_cases,
        sample_items,
        dispatcher,
        views,
        platform,
        receivers,
        catalog,
        port,
    })
}

fn startup_problem(key: &str, message: String) -> StartupError {
    StartupError::new(vec![Problem::new(Some("app"), Some(key), message)])
}
