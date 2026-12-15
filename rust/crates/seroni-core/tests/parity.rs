//! Integration tests for `seroni_core::errlog` structured error logging & single-report
//! deduplication (tracing contract §9.7–9.8) and built-in `list` / `config-schema` declaration
//! commands.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::error::Error;
use std::fmt;
use std::io::{self, Write};
use std::process::ExitCode;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use seroni_core::config::{
    ConfigSchemaOutput, DriverSpec, Environment, InstanceSection, Key, KeySpec, KeyType, Optional,
    Present, Setting,
};
use seroni_core::errlog::{
    self, ErrorFields, ErrorOrigin, Fielder, KEY_CAUSE, KEY_CAUSE_TYPE, KEY_CODE, KEY_ERROR,
    KEY_KIND, KEY_ORIGIN, KEY_TYPE, Reported, ReportedBox, ReportedError,
};
use seroni_core::{
    AppBuilder, AppName, ApplicationCode, Boot, BoxFuture, CausationId, ClientId, Command,
    CommandInfo, Context, CorrelationId, DeclarationCommand, Declarations, DeclaredSnapshot,
    ExecutionId, Module, ModuleId, PrincipalId, PrincipalKind, Secret, ServiceError, launch,
};
use tracing::field::{Field, Visit};
use tracing::span::{Attributes, Id, Record};
use tracing::{Event, Level, Metadata, Subscriber, subscriber};

// ---------------------------------------------------------------------------
// Minimal tracing subscriber to verify emitted fields & single-report skipping
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RecordedEvent {
    level: Level,
    fields: BTreeMap<String, String>,
}

#[derive(Default)]
struct FieldCollector(BTreeMap<String, String>);

impl Visit for FieldCollector {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.0.insert(field.name().to_owned(), value.to_owned());
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        self.0.insert(field.name().to_owned(), format!("{value:?}"));
    }
}

#[derive(Clone, Default)]
struct CaptureSubscriber {
    events: Arc<Mutex<Vec<RecordedEvent>>>,
}

impl Subscriber for CaptureSubscriber {
    fn enabled(&self, _metadata: &Metadata<'_>) -> bool {
        true
    }

    fn new_span(&self, _span: &Attributes<'_>) -> Id {
        Id::from_u64(1)
    }

    fn record(&self, _span: &Id, _values: &Record<'_>) {}
    fn record_follows_from(&self, _span: &Id, _follows: &Id) {}

    fn event(&self, event: &Event<'_>) {
        let mut visitor = FieldCollector::default();
        event.record(&mut visitor);
        self.events.lock().unwrap().push(RecordedEvent {
            level: *event.metadata().level(),
            fields: visitor.0,
        });
    }

    fn enter(&self, _span: &Id) {}
    fn exit(&self, _span: &Id) {}
}

// ---------------------------------------------------------------------------
// Test error types
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct CustomAppError {
    code: &'static str,
    kind: &'static str,
    msg: String,
    origin: ErrorOrigin,
    cause: Option<Box<dyn Error + Send + Sync + 'static>>,
}

impl fmt::Display for CustomAppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.msg)
    }
}

impl Error for CustomAppError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        self.cause.as_deref().map(|e| e as &(dyn Error + 'static))
    }
}

impl Fielder for CustomAppError {
    fn error_fields(&self) -> ErrorFields {
        let mut f = ErrorFields::new(&self.msg, "CustomAppError")
            .with_code(self.code)
            .with_kind(self.kind)
            .with_origin(self.origin);
        if let Some(cause) = self.cause.as_deref() {
            f = f.with_cause(cause);
        }
        f
    }
}

#[derive(Debug)]
struct DemoServiceError {
    status: u16,
    code: &'static str,
    kind: &'static str,
    message: String,
    details: BTreeMap<String, String>,
    origin: ErrorOrigin,
    cause: Option<io::Error>,
    reported: bool,
}

impl ServiceError for DemoServiceError {
    fn http_status(&self) -> u16 {
        self.status
    }
    fn code(&self) -> &str {
        self.code
    }
    fn message(&self) -> &str {
        &self.message
    }
    fn details(&self) -> &BTreeMap<String, String> {
        &self.details
    }
    fn error_kind(&self) -> Option<&str> {
        Some(self.kind)
    }
    fn origin(&self) -> Option<ErrorOrigin> {
        Some(self.origin)
    }
    fn error_cause(&self) -> Option<&(dyn Error + 'static)> {
        self.cause.as_ref().map(|e| e as &(dyn Error + 'static))
    }
    fn reported(&self) -> bool {
        self.reported
    }
    fn mark_reported(&mut self) {
        self.reported = true;
    }
}

#[test]
fn errlog_emits_structured_fields_with_context_and_skips_when_reported() {
    let sub = CaptureSubscriber::default();
    let events = Arc::clone(&sub.events);

    let ctx = Context::new(ClientId::new("acme").unwrap())
        .with_principal_of_kind(PrincipalId::new("usr_42").unwrap(), PrincipalKind::User)
        .with_application(ApplicationCode::new("orders").unwrap())
        .with_correlation(CorrelationId::new("corr-99").unwrap())
        .with_causation(CausationId::new("cause-1").unwrap())
        .with_execution(ExecutionId::new("exec-7").unwrap());

    let mut details = BTreeMap::new();
    details.insert("secret_note".to_owned(), "never-logged".to_owned());

    let mut err = DemoServiceError {
        status: 500,
        code: "ORDER_SAVE_FAILED",
        kind: "internal",
        message: "The operation could not be completed (ORDER_SAVE_FAILED).".to_owned(),
        details,
        origin: errlog::origin(),
        cause: Some(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "write to https://svc:topsecret@db.internal:5432/orders?password=abc failed",
        )),
        reported: false,
    };

    subscriber::with_default(sub, || {
        // First boundary logs at ERROR.
        assert!(errlog::log_service_error(
            "use case failed",
            &err,
            Some(&ctx)
        ));
        err.mark_reported();
        // Second boundary (e.g. HTTP error mapper) sees `reported() == true` and skips.
        assert!(!errlog::log_service_error("http mapping", &err, Some(&ctx)));

        // Custom Fielder wrapped in ReportedError also skips when reported, emits at WARN when unreported.
        let custom = CustomAppError {
            code: "EXPORT_RETRY",
            kind: "transient",
            msg: "export failed with Bearer tok_secret_xyz".to_owned(),
            origin: ErrorOrigin::here(),
            cause: None,
        };
        let unreported = ReportedError::unreported(custom);
        assert!(!unreported.is_reported());
        assert!(errlog::log_warn(
            "retrying export",
            &unreported.error_fields(),
            None
        ));
        let reported = unreported.with_reported(true);
        assert!(reported.is_reported());
        assert!(!errlog::log_warn(
            "should skip",
            &reported.error_fields(),
            None
        ));
    });

    let recorded = events.lock().unwrap();
    assert_eq!(
        recorded.len(),
        2,
        "expected exactly 1 ERROR + 1 WARN event, got {recorded:?}"
    );

    let err_ev = &recorded[0];
    assert_eq!(err_ev.level, Level::ERROR);
    assert_eq!(
        err_ev.fields.get(KEY_CODE).map(String::as_str),
        Some("ORDER_SAVE_FAILED")
    );
    assert_eq!(
        err_ev.fields.get(KEY_KIND).map(String::as_str),
        Some("internal")
    );
    assert!(err_ev.fields.contains_key(KEY_ORIGIN));
    assert!(
        err_ev
            .fields
            .get(KEY_TYPE)
            .unwrap()
            .contains("DemoServiceError")
    );
    let cause_text = err_ev.fields.get(KEY_CAUSE).unwrap();
    assert!(cause_text.contains("https://db.internal:5432/orders"));
    assert!(!cause_text.contains("topsecret"));
    assert!(!cause_text.contains("password=abc"));
    assert_eq!(
        err_ev.fields.get(KEY_CAUSE_TYPE).map(String::as_str),
        Some("std::io::Error(BrokenPipe)")
    );
    assert_eq!(
        err_ev.fields.get("client").map(String::as_str),
        Some("acme")
    );
    assert_eq!(
        err_ev.fields.get("correlation_id").map(String::as_str),
        Some("corr-99")
    );
    assert_eq!(
        err_ev.fields.get("principal").map(String::as_str),
        Some("usr_42")
    );
    assert_eq!(
        err_ev.fields.get("principal_kind").map(String::as_str),
        Some("USER")
    );
    assert_eq!(
        err_ev.fields.get("application").map(String::as_str),
        Some("orders")
    );
    assert_eq!(
        err_ev.fields.get("causation_id").map(String::as_str),
        Some("cause-1")
    );
    assert_eq!(
        err_ev.fields.get("execution_id").map(String::as_str),
        Some("exec-7")
    );
    assert!(err_ev.fields.values().all(|v| !v.contains("never-logged")));

    let warn_ev = &recorded[1];
    assert_eq!(warn_ev.level, Level::WARN);
    assert_eq!(
        warn_ev.fields.get(KEY_ERROR).map(String::as_str),
        Some("export failed with Bearer [REDACTED]")
    );
    assert!(!warn_ev.fields.contains_key("client"));
}

#[test]
fn errlog_dyn_service_error_and_reported_box() {
    let err = DemoServiceError {
        status: 404,
        code: "NOT_FOUND",
        kind: "not_found",
        message: "Order not found.".to_owned(),
        details: BTreeMap::new(),
        origin: ErrorOrigin::here(),
        cause: None,
        reported: false,
    };
    let dyn_err: &dyn ServiceError = &err;
    let fields = dyn_err.error_fields();
    assert_eq!(fields.error_code.as_deref(), Some("NOT_FOUND"));
    assert_eq!(fields.error_kind.as_deref(), Some("not_found"));
    assert!(fields.error_type.contains("DemoServiceError"));
    assert!(!dyn_err.is_reported());

    let boxed = ReportedBox::boxed(io::Error::other("disk full"));
    let dyn_reported: &dyn Reported = &boxed;
    assert!(dyn_reported.is_reported());
    assert!(errlog::is_reported_error(&boxed));
    let attrs = errlog::attrs_for_error(&boxed);
    assert!(
        attrs
            .iter()
            .any(|(k, v)| *k == KEY_ERROR && v == "disk full")
    );
}

// ---------------------------------------------------------------------------
// Built-in `list` and `config-schema` declaration commands
// ---------------------------------------------------------------------------

const ORDERS_PORT: Setting<u16, Present> =
    Setting::new(Key::of("orders.port"), "HTTP listen port.")
        .default(8080)
        .with_range("1..=65535");
const ORDERS_API_KEY: Setting<Secret, Present> =
    Setting::new(Key::of("orders.api-key"), "Upstream API key.").required();
const ORDERS_CRED_TEXT: Setting<String, Present> =
    Setting::new(Key::of("orders.signing-key"), "Signing key text.").default("do-not-expose");
const ORDERS_TIMEOUT: Setting<Duration, Optional> =
    Setting::new(Key::of("orders.timeout"), "Upstream call timeout.");

struct LegacyDeclCommand;
impl DeclarationCommand for LegacyDeclCommand {
    fn name(&self) -> &'static str {
        "openapi"
    }
    fn run(&self, _args: Vec<String>, out: &mut dyn Write) -> ExitCode {
        writeln!(out, "{{\"openapi\":\"3.1.0\"}}").unwrap();
        ExitCode::SUCCESS
    }
}

struct SnapshotInspectCommand;
impl DeclarationCommand for SnapshotInspectCommand {
    fn name(&self) -> &'static str {
        "inspect-snap"
    }
    fn description(&self) -> &'static str {
        "Inspect declared snapshot counts."
    }
    fn run(&self, _args: Vec<String>, _out: &mut dyn Write) -> ExitCode {
        ExitCode::FAILURE
    }
    fn run_with_snapshot(
        &self,
        snapshot: &DeclaredSnapshot,
        _args: Vec<String>,
        out: &mut dyn Write,
    ) -> ExitCode {
        writeln!(
            out,
            "modules={} settings={} claims={}",
            snapshot.modules.len(),
            snapshot.settings.len(),
            snapshot.claimed_components.len()
        )
        .unwrap();
        ExitCode::SUCCESS
    }
}

struct OrdersModule;

impl Module for OrdersModule {
    type Declared = ();

    fn id(&self) -> ModuleId {
        ModuleId::of("orders")
    }

    fn declare(self, d: &mut Declarations<'_>) {
        d.claim_component("orders");
        d.setting(ORDERS_PORT);
        d.setting(ORDERS_API_KEY);
        d.setting(ORDERS_CRED_TEXT);
        d.setting(ORDERS_TIMEOUT);
        d.instances(
            InstanceSection::new("stores", "ObjectStore")
                .default_driver("s3")
                .driver(DriverSpec::new(
                    "s3",
                    [
                        KeySpec::new("bucket", KeyType::String).required(),
                        KeySpec::new("secret-key", KeyType::Secret).required(),
                    ],
                )),
        );
        d.declaration_command(LegacyDeclCommand);
        d.declaration_command(SnapshotInspectCommand);
        d.command("sync", "Synchronize definitions with the platform.");
    }
}

fn demo_app() -> AppBuilder {
    let mut app = AppBuilder::new(AppName::of("demo"));
    app.module(OrdersModule);
    app
}

#[test]
fn list_command_outputs_sorted_table_json_and_yaml() {
    let app = demo_app();

    // Default table
    let mut table_out = Vec::new();
    let code = app
        .run_declaration_command("list", vec![], &mut table_out)
        .unwrap();
    assert_eq!(code, ExitCode::SUCCESS);
    let table = String::from_utf8(table_out).unwrap();
    let lines: Vec<&str> = table.lines().collect();
    assert!(lines[0].starts_with("COMMAND"));
    // Verify deterministic alphabetical order of command names.
    let names: Vec<&str> = lines[1..]
        .iter()
        .map(|l| l.split_whitespace().next().unwrap())
        .collect();
    assert_eq!(
        names,
        vec![
            "config-schema",
            "inspect-snap",
            "list",
            "openapi",
            "serve",
            "sync"
        ]
    );
    assert!(table.contains("Synchronize definitions with the platform."));
    assert!(table.contains("Start the application."));

    // --json
    let mut json_out = Vec::new();
    let code = app
        .run_declaration_command("list", vec!["--json".to_owned()], &mut json_out)
        .unwrap();
    assert_eq!(code, ExitCode::SUCCESS);
    let parsed: Vec<CommandInfo> = serde_json::from_slice(&json_out).unwrap();
    let json_names: Vec<&str> = parsed.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(json_names, names);
    let sync_cmd = parsed.iter().find(|c| c.name == "sync").unwrap();
    assert_eq!(sync_cmd.phase, "boot");
    assert_eq!(sync_cmd.module, "orders");

    // --yaml
    let mut yaml_out = Vec::new();
    let code = app
        .run_declaration_command("list", vec!["--yaml".to_owned()], &mut yaml_out)
        .unwrap();
    assert_eq!(code, ExitCode::SUCCESS);
    let yaml_parsed: Vec<CommandInfo> =
        serde_norway::from_str(&String::from_utf8(yaml_out).unwrap()).unwrap();
    assert_eq!(yaml_parsed, parsed);

    // Invalid flag -> exit 2
    let mut bad_out = Vec::new();
    let code = app
        .run_declaration_command("list", vec!["--bogus".to_owned()], &mut bad_out)
        .unwrap();
    assert_eq!(code, ExitCode::from(2));
}

#[test]
fn config_schema_command_matches_go_java_and_withholds_secret_defaults() {
    let app = demo_app();

    // Direct API: setting_schemas() & declared_snapshot()
    let schemas = app.setting_schemas();
    let keys: Vec<&str> = schemas.iter().map(|s| s.key.as_str()).collect();
    let mut sorted_keys = keys.clone();
    sorted_keys.sort();
    assert_eq!(keys, sorted_keys, "setting_schemas must be sorted by key");

    let max_series = schemas
        .iter()
        .find(|s| s.key == "app.metrics.max-series")
        .unwrap();
    assert_eq!(max_series.range.as_deref(), Some("1..=100000"));
    assert_eq!(max_series.default.as_deref(), Some("1000"));
    assert!(max_series.has_default);

    let api_key = schemas.iter().find(|s| s.key == "orders.api-key").unwrap();
    assert!(api_key.secret);
    assert!(api_key.required);
    assert!(!api_key.has_default);
    assert!(api_key.default.is_none());

    // Credential-named string setting with a default must also withhold its default.
    let cred_text = schemas
        .iter()
        .find(|s| s.key == "orders.signing-key")
        .unwrap();
    assert!(!cred_text.has_default);
    assert!(cred_text.default.is_none());

    // Default table format
    let mut table_out = Vec::new();
    let code = app
        .run_declaration_command("config-schema", vec![], &mut table_out)
        .unwrap();
    assert_eq!(code, ExitCode::SUCCESS);
    let table = String::from_utf8(table_out).unwrap();
    assert!(table.contains("KEY"));
    assert!(table.contains("orders.api-key"));
    assert!(table.contains("ORDERS_API_KEY"));
    assert!(table.contains("required,secret"));
    assert!(table.contains("stores.instances.<name>.bucket"));
    assert!(table.contains("STORES_INSTANCES_<NAME>_BUCKET"));
    assert!(!table.contains("do-not-expose"));

    // --json exact Go key shape check via serde_json::Value
    let mut json_out = Vec::new();
    let code = app
        .run_declaration_command("config-schema", vec!["--json".to_owned()], &mut json_out)
        .unwrap();
    assert_eq!(code, ExitCode::SUCCESS);
    let json_text = String::from_utf8(json_out).unwrap();
    assert!(!json_text.contains("do-not-expose"));
    let v: Value = serde_json::from_str(&json_text).unwrap();
    let settings_arr = v["settings"].as_array().unwrap();
    let port_entry = settings_arr
        .iter()
        .find(|e| e["key"] == "orders.port")
        .unwrap();
    assert_eq!(port_entry["module"], "orders");
    assert_eq!(port_entry["env"], "ORDERS_PORT");
    assert_eq!(port_entry["default"], "8080");
    assert_eq!(port_entry["hasDefault"], true);
    assert_eq!(port_entry["required"], false);
    assert_eq!(port_entry["secret"], false);
    assert_eq!(port_entry["description"], "HTTP listen port.");
    assert_eq!(port_entry["range"], "1..=65535");

    let api_entry = settings_arr
        .iter()
        .find(|e| e["key"] == "orders.api-key")
        .unwrap();
    assert!(api_entry.get("default").is_none());
    assert_eq!(api_entry["hasDefault"], false);
    assert_eq!(api_entry["required"], true);
    assert_eq!(api_entry["secret"], true);

    let sections_arr = v["sections"].as_array().unwrap();
    assert_eq!(sections_arr.len(), 1);
    assert_eq!(sections_arr[0]["path"], "stores");
    assert_eq!(sections_arr[0]["capability"], "ObjectStore");
    assert_eq!(sections_arr[0]["defaultDriver"], "s3");

    // --yaml parses cleanly into ConfigSchemaOutput
    let mut yaml_out = Vec::new();
    let code = app
        .run_declaration_command("config-schema", vec!["--yaml".to_owned()], &mut yaml_out)
        .unwrap();
    assert_eq!(code, ExitCode::SUCCESS);
    let yaml_doc: ConfigSchemaOutput =
        serde_norway::from_str(&String::from_utf8(yaml_out).unwrap()).unwrap();
    assert_eq!(yaml_doc.settings, schemas);
    assert_eq!(yaml_doc.sections.len(), 1);
}

#[test]
fn existing_declaration_command_and_snapshot_command_both_work() {
    let app = demo_app();

    let mut legacy_out = Vec::new();
    let code = app
        .run_declaration_command("openapi", vec![], &mut legacy_out)
        .unwrap();
    assert_eq!(code, ExitCode::SUCCESS);
    assert_eq!(
        String::from_utf8(legacy_out).unwrap(),
        "{\"openapi\":\"3.1.0\"}\n"
    );

    let mut snap_out = Vec::new();
    let code = app
        .run_declaration_command("inspect-snap", vec![], &mut snap_out)
        .unwrap();
    assert_eq!(code, ExitCode::SUCCESS);
    assert_eq!(
        String::from_utf8(snap_out).unwrap(),
        format!(
            "modules=2 settings={} claims=2\n",
            app.setting_schemas().len()
        )
    );
}

#[tokio::test]
async fn launch_runs_built_in_list_and_config_schema_without_running_build() {
    // Notice orders.api-key is required and unset: `configure()` would fail, and `build` panics
    // if reached. Declaration-phase commands must run before both!
    let code = launch(
        demo_app(),
        ["demo".to_owned(), "list".to_owned()],
        async |_boot: &mut Boot| -> Result<(), seroni_core::StartupError> {
            panic!("build must not run for declaration-phase command `list`");
        },
    )
    .await;
    assert_eq!(code, ExitCode::SUCCESS);

    let code = launch(
        demo_app(),
        ["demo".to_owned(), "config-schema".to_owned()],
        async |_boot: &mut Boot| -> Result<(), seroni_core::StartupError> {
            panic!("build must not run for declaration-phase command `config-schema`");
        },
    )
    .await;
    assert_eq!(code, ExitCode::SUCCESS);
}

struct RuntimeOnlyCmd;
impl Command for RuntimeOnlyCmd {
    fn name(&self) -> &'static str {
        "reconcile"
    }
    fn description(&self) -> &'static str {
        "Run one-shot reconciliation."
    }
    fn run<'a>(
        &'a self,
        _args: Vec<String>,
        _out: &'a mut (dyn Write + Send),
    ) -> BoxFuture<'a, ExitCode> {
        Box::pin(async { ExitCode::SUCCESS })
    }
}

struct CollidingBootCmd;
impl Command for CollidingBootCmd {
    fn name(&self) -> &'static str {
        "list"
    }
    fn run<'a>(
        &'a self,
        _args: Vec<String>,
        _out: &'a mut (dyn Write + Send),
    ) -> BoxFuture<'a, ExitCode> {
        Box::pin(async { ExitCode::SUCCESS })
    }
}

#[tokio::test]
async fn built_command_infos_includes_runtime_commands_and_rejects_collisions_with_builtins() {
    let dir = tempfile::tempdir().unwrap();
    let built = AppBuilder::new(AppName::of("cmd-test"))
        .config_dir(dir.path().join("none"))
        .environment(Environment::from_pairs([("APP_ENV", "test")]))
        .configure()
        .await
        .unwrap()
        .build(async |boot: &mut Boot| {
            boot.command(RuntimeOnlyCmd);
            Ok(())
        })
        .await
        .unwrap();

    let infos = built.command_infos();
    let reconcile = infos.iter().find(|c| c.name == "reconcile").unwrap();
    assert_eq!(reconcile.phase, "boot");
    assert_eq!(reconcile.description, "Run one-shot reconciliation.");
    assert!(infos.iter().any(|c| c.name == "list"));
    assert!(infos.iter().any(|c| c.name == "config-schema"));

    // Registering a boot command named "list" collides with the built-in declaration command.
    let err = AppBuilder::new(AppName::of("cmd-collide"))
        .config_dir(dir.path().join("none"))
        .environment(Environment::from_pairs([("APP_ENV", "test")]))
        .configure()
        .await
        .unwrap()
        .build(async |boot: &mut Boot| {
            boot.command(CollidingBootCmd);
            Ok(())
        })
        .await
        .unwrap_err();
    assert!(
        err.problems()
            .iter()
            .any(|p| p.to_string().contains("command claimed twice"))
    );
}
