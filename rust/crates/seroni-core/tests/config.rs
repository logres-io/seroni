//! Configuration through the application builder: sources and their order, application defaults,
//! `.env` files, problems (core contract section 4 and the env-files contract).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use std::fs;
use std::time::Duration;

use seroni_core::config::{Environment, Key, Optional, Present, Setting, SettingHandle};
use seroni_core::{AppBuilder, AppName, Declarations, Module, ModuleId, Secret, StartupError};

const PORT: Setting<i32, Present> = Setting::new(Key::of("svc.port"), "port").default(8080);
const NAME: Setting<String, Present> = Setting::new(Key::of("svc.name"), "name").required();
const NOTE: Setting<String, Optional> = Setting::new(Key::of("svc.note"), "note");
const TIMEOUT: Setting<Duration, Present> =
    Setting::new(Key::of("svc.timeout"), "timeout").default(Duration::from_secs(1));
const PASSWORD: Setting<Secret, Optional> = Setting::new(Key::of("svc.password"), "password");
const TAGS: Setting<Vec<String>, Present> =
    Setting::new(Key::of("svc.tags"), "tags").default_list(&["a"]);

struct Svc;
struct SvcHandles {
    port: SettingHandle<i32, Present>,
    name: SettingHandle<String, Present>,
    note: SettingHandle<String, Optional>,
    timeout: SettingHandle<Duration, Present>,
    password: SettingHandle<Secret, Optional>,
    tags: SettingHandle<Vec<String>, Present>,
}

impl Module for Svc {
    type Declared = SvcHandles;
    fn id(&self) -> ModuleId {
        ModuleId::of("svc")
    }
    fn declare(self, d: &mut Declarations<'_>) -> SvcHandles {
        SvcHandles {
            port: d.setting(PORT),
            name: d.setting(NAME),
            note: d.setting(NOTE),
            timeout: d.setting(TIMEOUT),
            password: d.setting(PASSWORD),
            tags: d.setting(TAGS),
        }
    }
}

fn app(dir: &tempfile::TempDir, env: &[(&str, &str)]) -> (AppBuilder, SvcHandles) {
    let mut app = AppBuilder::new(AppName::of("cfg-test"))
        .config_dir(dir.path())
        .environment(Environment::from_pairs(env.iter().map(|(k, v)| (*k, *v))));
    let h = app.module(Svc);
    (app, h)
}

fn write(dir: &tempfile::TempDir, name: &str, text: &str) {
    fs::write(dir.path().join(name), text).unwrap();
}

fn lines(e: &StartupError, dir: &tempfile::TempDir) -> Vec<String> {
    let prefix = format!("{}/", dir.path().display());
    e.problems()
        .iter()
        .map(|p| p.to_string().replace(&prefix, ""))
        .collect()
}

#[tokio::test]
async fn sources_in_order_and_typed_reads() {
    let dir = tempfile::tempdir().unwrap();
    write(
        &dir,
        ".env",
        "SVC_NAME=from-file\nSVC_PORT=1\nSVC_NOTE=n\nSVC_TAGS=x, y\nSVC_TIMEOUT=9s\n",
    );
    write(&dir, ".env.local", "SVC_PORT=2\nSVC_PASSWORD=hunter2\n");
    let (app, h) = app(
        &dir,
        &[
            ("APP_ENV", "test"),
            ("SVC_PORT", "3"),
            ("SVC_TIMEOUT", "PT0.5S"),
        ],
    );
    let app = app.defaults([("svc.tags", "from-code"), ("svc.timeout", "7s")]);
    let c = app.configure().await.unwrap();
    let cfg = c.config();
    assert_eq!(cfg.environment(), "test");
    assert_eq!(cfg.get(h.port), 3);
    assert_eq!(cfg.get(h.name), "from-file");
    assert_eq!(cfg.find(h.note).as_deref(), Some("n"));
    assert_eq!(cfg.get(h.timeout), Duration::from_millis(500));
    assert_eq!(cfg.find(h.password).unwrap().reveal(), "hunter2");
    assert_eq!(cfg.get(h.tags), vec!["x".to_owned(), "y".to_owned()]);
    assert!(cfg.warnings().is_empty());
}

#[tokio::test]
async fn application_defaults_sit_above_the_declaration_and_below_every_file() {
    let dir = tempfile::tempdir().unwrap();
    write(&dir, ".env", "SVC_NAME=x\n");
    let (app, h) = app(&dir, &[]);
    let app = app.defaults([("svc.port", "9000"), ("svc.note", "from-code")]);
    let c = app.configure().await.unwrap();
    assert_eq!(c.config().get(h.port), 9000);
    assert_eq!(c.config().find(h.note).as_deref(), Some("from-code"));
    let status = c
        .config()
        .statuses()
        .iter()
        .find(|s| s.key == "svc.port")
        .unwrap();
    assert_eq!(status.source, "application defaults");
}

#[tokio::test]
async fn the_files_are_ignored_outside_local_and_test_with_one_warning_each() {
    let dir = tempfile::tempdir().unwrap();
    write(&dir, ".env", "SVC_NAME=from-file\n");
    write(&dir, ".env.local", "SVC_PASSWORD=hunter2\n");
    let (first, _h) = app(&dir, &[("APP_ENV", "prod")]);
    let e = first.configure().await.unwrap_err();
    assert_eq!(
        lines(&e, &dir),
        vec![
            "module 'svc': key 'svc.name': missing required setting; set it in .env (local and test only) or as environment variable SVC_NAME"
        ]
    );
    let (second, _h) = app(&dir, &[("APP_ENV", "prod"), ("SVC_NAME", "x")]);
    let c = second.configure().await.unwrap();
    let shown = |name: &str| format!("{}/{name}", dir.path().display());
    assert_eq!(
        c.config().warnings(),
        [
            format!(
                "{} is ignored: APP_ENV is 'prod', and the configuration files are read only when it is local or test",
                shown(".env")
            ),
            format!(
                "{} is ignored: APP_ENV is 'prod', and the configuration files are read only when it is local or test",
                shown(".env.local")
            ),
        ]
    );
}

#[tokio::test]
async fn every_problem_at_once_and_secrets_never_quoted() {
    let dir = tempfile::tempdir().unwrap();
    write(&dir, ".env", "SVC_PORT=eighty\nSVC_TIMEOUT=5 minutes\n");
    let (app, _h) = app(&dir, &[("SVC_PASSWORD", "")]);
    let e = app.configure().await.unwrap_err();
    assert_eq!(
        lines(&e, &dir),
        vec![
            "module 'svc': key 'svc.port' (from .env): expected an integer, found 'eighty'",
            "module 'svc': key 'svc.name': missing required setting; set it in .env (local and test only) or as environment variable SVC_NAME",
            "module 'svc': key 'svc.timeout' (from .env): expected a duration such as 500ms, 30s, 5m, 2h, 1d or PT30S, found '5 minutes'",
        ]
    );
}

#[tokio::test]
async fn a_yaml_configuration_file_fails_start_up() {
    let dir = tempfile::tempdir().unwrap();
    write(&dir, ".env", "SVC_NAME=x\n");
    write(&dir, "application.yaml", "svc:\n  name: y\n");
    fs::create_dir(dir.path().join("config")).unwrap();
    fs::write(
        dir.path().join("config").join("secrets.local.yaml"),
        "svc:\n  password: z\n",
    )
    .unwrap();
    let (app, _h) = app(&dir, &[("APP_ENV", "prod"), ("SVC_NAME", "x")]);
    let e = app.configure().await.unwrap_err();
    let move_to = "no longer read: move its values to .env, the defaults of the application, or the deployment's environment (`seroni config from-yaml` converts it)";
    assert_eq!(
        lines(&e, &dir),
        vec![
            format!("application.yaml is {move_to}"),
            format!("config/secrets.local.yaml is {move_to}"),
        ]
    );
}

#[tokio::test]
async fn a_secret_is_not_given_in_the_committed_file() {
    let dir = tempfile::tempdir().unwrap();
    write(&dir, ".env", "SVC_NAME=x\nSVC_PASSWORD=hunter2\n");
    let (app, _h) = app(&dir, &[]);
    let e = app.configure().await.unwrap_err();
    assert_eq!(
        lines(&e, &dir),
        vec![
            "module 'svc': key 'svc.password' (from .env): line 2: SVC_PASSWORD: a secret is not given in this file, which is committed; put it in .env.local or the environment"
        ]
    );
}

#[tokio::test]
async fn names_that_are_not_settings_are_ignored_with_one_warning_per_file() {
    let dir = tempfile::tempdir().unwrap();
    write(
        &dir,
        ".env",
        "SVC_NAME=x\nAWS_PROFILE=dev\nHTTPS_PROXY=http://p\n",
    );
    let (app, _h) = app(&dir, &[]);
    let c = app.configure().await.unwrap();
    assert_eq!(
        c.config().warnings(),
        [format!(
            "{}/.env: these names are not settings and are not passed to the environment, so they are ignored: AWS_PROFILE, HTTPS_PROXY",
            dir.path().display()
        )]
    );
}

#[tokio::test]
async fn duplicate_declarations_modules_and_collisions() {
    const A: Setting<String, Optional> = Setting::new(Key::of("mail.host-name"), "a");
    const B: Setting<String, Optional> = Setting::new(Key::of("mail.host_name"), "b");
    struct Mail;
    impl Module for Mail {
        type Declared = ();
        fn id(&self) -> ModuleId {
            ModuleId::of("mail")
        }
        fn declare(self, d: &mut Declarations<'_>) {
            d.setting(A);
            d.setting(B);
            d.setting(A);
        }
    }
    struct MailAgain;
    impl Module for MailAgain {
        type Declared = ();
        fn id(&self) -> ModuleId {
            ModuleId::of("mail")
        }
        fn declare(self, _d: &mut Declarations<'_>) {}
    }
    let dir = tempfile::tempdir().unwrap();
    write(&dir, ".env", "SVC_NAME=x\n");
    let (app, _h) = app(&dir, &[]);
    let mut app = app.without_key_rules();
    app.module(Mail);
    app.module(MailAgain);
    let e = app.configure().await.unwrap_err();
    assert_eq!(
        lines(&e, &dir),
        vec![
            "module 'mail': duplicate module id",
            "module 'mail': key 'mail.host-name': declared twice (first by module 'mail')",
            "module 'mail': key 'mail.host_name': reads environment variable MAIL_HOST_NAME, which key 'mail.host-name' (declared by module 'mail') reads too; keys may contain '_' and both '.' and '-' become '_', so rename one of them",
        ]
    );
}

#[tokio::test]
async fn removed_keys_and_claimed_components_fail_startup() {
    let dir = tempfile::tempdir().unwrap();
    write(
        &dir,
        ".env",
        "SVC_NAME=x\nAPP_UNKNOWN_KEY=1\nLOCKS_DEFAULT=main\nHTTP_CLIENTS_INSTANCES_BILLING_BASE_URL=https://billing.example.com\nDATABASE_DEFAULT=main\n",
    );
    let (app, _h) = app(&dir, &[]);
    let e = app.configure().await.unwrap_err();
    let msgs = lines(&e, &dir);
    assert!(
        msgs.iter()
            .any(|m| m.contains("APP_UNKNOWN_KEY") && m.contains("unknown setting")),
        "{msgs:?}"
    );
    assert!(
        msgs.iter().any(|m| m.contains("LOCKS_DEFAULT")
            && m.contains("moved to code")
            && m.contains("/framework/core/config/#migrating-older-configuration")),
        "{msgs:?}"
    );
    assert!(
        msgs.iter()
            .any(|m| m.contains("HTTP_CLIENTS_INSTANCES_BILLING_BASE_URL")
                && m.contains("moved to code")
                && m.contains("HttpClients::register")),
        "{msgs:?}"
    );
    assert!(
        msgs.iter().any(|m| m.contains("DATABASE_DEFAULT")
            && m.contains("moved to code")
            && m.contains("the first instance named in code")),
        "{msgs:?}"
    );
}

#[test]
fn config_schema_env_is_the_commented_env_example() {
    let dir = tempfile::tempdir().unwrap();
    let (app, _h) = app(&dir, &[]);
    let mut out = Vec::new();
    app.run_declaration_command("config-schema", vec!["--env".to_owned()], &mut out)
        .unwrap();
    let text = String::from_utf8(out).unwrap();
    assert!(text.starts_with("# Every setting of this application as a NAME=value line"));
    assert!(text.contains("\n# port\n# Type: an integer. Default: 8080.\n# SVC_PORT=8080\n"));
    assert!(text.contains(
        "\n# password\n# Type: a string. Secret: give it in .env.local or the environment, never in .env.\n# SVC_PASSWORD=\n"
    ));
    assert!(text.contains("\n# name\n# Type: a string. Required.\n# SVC_NAME=\n"));
}
