//! Legacy keys: a setting read under older spellings (config-and-code contract section 8a).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use std::fmt;
use std::fs;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use seroni_core::config::{
    Environment, Key, LegacyKeyUse, Optional, Present, Setting, SettingHandle,
};
use seroni_core::{AppBuilder, AppName, Declarations, Module, ModuleId, Secret, StartupError};
use tracing::field::{Field, Visit};
use tracing::span::{Attributes, Id, Record};
use tracing::{Event, Level, Metadata, Subscriber, subscriber};

const URL: Setting<String, Optional> = Setting::new(Key::of("new.base-url"), "the base URL")
    .with_legacy_keys(&[Key::of("old.base-url")]);
const TIMEOUT: Setting<Duration, Present> = Setting::new(Key::of("new.timeout"), "the timeout")
    .default(Duration::from_secs(30))
    .with_legacy_keys(&[Key::of("old.timeout")]);
const TOKEN: Setting<Secret, Optional> = Setting::new(Key::of("new.api-token"), "the token")
    .with_legacy_keys(&[Key::of("old.api-token")]);
const PLAIN: Setting<String, Optional> = Setting::new(Key::of("new.plain"), "no legacy key");
const TWO: Setting<String, Optional> = Setting::new(Key::of("new.two"), "two legacy keys")
    .with_legacy_keys(&[Key::of("old.two"), Key::of("older.two")]);

struct Svc {
    claim: bool,
}

struct Handles {
    url: SettingHandle<String, Optional>,
    timeout: SettingHandle<Duration, Present>,
    token: SettingHandle<Secret, Optional>,
    two: SettingHandle<String, Optional>,
}

impl Module for Svc {
    type Declared = Handles;
    fn id(&self) -> ModuleId {
        ModuleId::of("svc")
    }
    fn declare(self, d: &mut Declarations<'_>) -> Handles {
        if self.claim {
            d.claim_component("new");
            d.claim_legacy_component("old");
        }
        d.setting(PLAIN);
        Handles {
            url: d.setting(URL),
            timeout: d.setting(TIMEOUT),
            token: d.setting(TOKEN),
            two: d.setting(TWO),
        }
    }
}

struct Rig {
    dir: tempfile::TempDir,
    env: Vec<(String, String)>,
    claim: bool,
}

impl Rig {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
            env: vec![("APP_ENV".to_owned(), "test".to_owned())],
            claim: true,
        }
    }
    fn file(self, name: &str, text: &str) -> Self {
        fs::write(self.dir.path().join(name), text).unwrap();
        self
    }
    fn env(mut self, k: &str, v: &str) -> Self {
        self.env.push((k.to_owned(), v.to_owned()));
        self
    }
    fn builder(&self) -> (AppBuilder, Handles) {
        let mut app = AppBuilder::new(AppName::of("legacy-test"))
            .config_dir(self.dir.path())
            .environment(Environment::from_pairs(self.env.clone()));
        let h = app.module(Svc { claim: self.claim });
        (app, h)
    }
}

fn texts(e: &StartupError) -> Vec<String> {
    e.problems().iter().map(ToString::to_string).collect()
}

// ---- a capture of the framework's log -----------------------------------------------------------

#[derive(Default)]
struct Fields(Vec<(String, String)>);
impl Visit for Fields {
    fn record_debug(&mut self, f: &Field, v: &dyn fmt::Debug) {
        self.0.push((f.name().to_owned(), format!("{v:?}")));
    }
}

type Recorded = (Level, Vec<(String, String)>);

#[derive(Clone, Default)]
struct Capture {
    events: Arc<Mutex<Vec<Recorded>>>,
}

impl Subscriber for Capture {
    fn enabled(&self, _: &Metadata<'_>) -> bool {
        true
    }
    fn new_span(&self, _: &Attributes<'_>) -> Id {
        Id::from_u64(1)
    }
    fn record(&self, _: &Id, _: &Record<'_>) {}
    fn record_follows_from(&self, _: &Id, _: &Id) {}
    fn event(&self, event: &Event<'_>) {
        let mut f = Fields::default();
        event.record(&mut f);
        self.events
            .lock()
            .unwrap()
            .push((*event.metadata().level(), f.0));
    }
    fn enter(&self, _: &Id) {}
    fn exit(&self, _: &Id) {}
}

impl Capture {
    /// The WARN events that carry a `legacy_key` field, as `legacy|key|source`.
    fn legacy_warnings(&self) -> Vec<String> {
        let get = |f: &[(String, String)], n: &str| {
            f.iter()
                .find(|(k, _)| k == n)
                .map(|(_, v)| v.clone())
                .unwrap_or_default()
        };
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(l, f)| *l == Level::WARN && f.iter().any(|(k, _)| k == "legacy_key"))
            .map(|(_, f)| {
                format!(
                    "{}|{}|{}",
                    get(f, "legacy_key"),
                    get(f, "key"),
                    get(f, "source")
                )
            })
            .collect()
    }
    fn all_text(&self) -> String {
        format!("{:?}", self.events.lock().unwrap())
    }
}

// ---- resolution (item 4) ------------------------------------------------------------------------

#[tokio::test]
async fn canonical_key_in_a_file_is_read_and_nothing_is_reported() {
    let rig = Rig::new().file("application.yaml", "new:\n  base-url: https://a.test\n");
    let (app, h) = rig.builder();
    let c = app.configure().await.unwrap();
    assert_eq!(c.config().find(h.url).as_deref(), Some("https://a.test"));
    assert!(c.config().legacy_key_uses().is_empty());
    assert!(c.config().statuses().iter().all(|s| !s.from_legacy_key
        && (s.key != "new.base-url" || s.source.ends_with("application.yaml"))));
}

#[tokio::test]
async fn legacy_key_in_a_file_is_the_canonical_value_with_one_use() {
    let rig = Rig::new().file(
        "application.yaml",
        "old:\n  base-url: https://a.test\n  timeout: 45s\n",
    );
    let (app, h) = rig.builder();
    let c = app.configure().await.unwrap();
    let cfg = c.config();
    assert_eq!(cfg.find(h.url).as_deref(), Some("https://a.test"));
    assert_eq!(cfg.get(h.timeout), Duration::from_secs(45));
    let uses: Vec<(&str, &str)> = cfg
        .legacy_key_uses()
        .iter()
        .map(|u| (u.legacy_key.as_str(), u.key.as_str()))
        .collect();
    assert_eq!(
        uses,
        [
            ("old.base-url", "new.base-url"),
            ("old.timeout", "new.timeout")
        ]
    );
    let st = cfg
        .statuses()
        .iter()
        .find(|s| s.key == "new.base-url")
        .unwrap();
    assert!(st.from_legacy_key);
    assert_eq!(st.legacy_keys, ["old.base-url"]);
    assert!(
        st.source
            .ends_with("application.yaml (legacy key old.base-url)"),
        "{}",
        st.source
    );
}

#[tokio::test]
async fn both_spellings_in_one_file_fail_even_when_equal() {
    let rig = Rig::new().file(
        "application.yaml",
        "new:\n  base-url: https://a.test\nold:\n  base-url: https://a.test\n",
    );
    let (app, _) = rig.builder();
    let e = app.configure().await.unwrap_err();
    let t = texts(&e);
    assert_eq!(t.len(), 1, "{t:?}");
    assert!(t[0].contains("key 'new.base-url'"), "{}", t[0]);
    assert!(
        t[0].contains("'new.base-url' and 'old.base-url'"),
        "{}",
        t[0]
    );
    assert!(t[0].contains("application.yaml"), "{}", t[0]);
}

#[tokio::test]
async fn a_null_legacy_key_says_nothing() {
    let rig = Rig::new().file(
        "application.yaml",
        "new:\n  base-url: https://a.test\nold:\n  base-url:\n",
    );
    let (app, h) = rig.builder();
    let c = app.configure().await.unwrap();
    assert_eq!(c.config().find(h.url).as_deref(), Some("https://a.test"));
    assert!(c.config().legacy_key_uses().is_empty());
}

#[tokio::test]
async fn legacy_environment_variable_beats_a_canonical_file_value() {
    let rig = Rig::new()
        .file("application.yaml", "new:\n  base-url: from-file\n")
        .env("OLD_BASE_URL", "from-env");
    let (app, h) = rig.builder();
    let c = app.configure().await.unwrap();
    assert_eq!(c.config().find(h.url).as_deref(), Some("from-env"));
    let u = &c.config().legacy_key_uses()[0];
    assert_eq!(u.source, "environment variable OLD_BASE_URL");
    let st = c
        .config()
        .statuses()
        .iter()
        .find(|s| s.key == "new.base-url")
        .unwrap();
    assert!(st.from_legacy_key);
    assert_eq!(
        st.source,
        "environment variable OLD_BASE_URL (legacy key old.base-url)"
    );
}

#[tokio::test]
async fn canonical_environment_variable_beats_a_legacy_file_value_and_the_stale_key_still_warns() {
    let rig = Rig::new()
        .file("application.yaml", "old:\n  base-url: from-file\n")
        .env("NEW_BASE_URL", "from-env");
    let (app, h) = rig.builder();
    let c = app.configure().await.unwrap();
    assert_eq!(c.config().find(h.url).as_deref(), Some("from-env"));
    assert_eq!(c.config().legacy_key_uses().len(), 1);
    assert!(
        !c.config()
            .statuses()
            .iter()
            .find(|s| s.key == "new.base-url")
            .unwrap()
            .from_legacy_key
    );
}

#[tokio::test]
async fn a_later_file_wins_whichever_spelling_each_file_uses() {
    let rig = Rig::new()
        .file("application.yaml", "old:\n  timeout: 10s\n")
        .file("application-test.yaml", "new:\n  timeout: 20s\n");
    let (app, h) = rig.builder();
    let c = app.configure().await.unwrap();
    assert_eq!(c.config().get(h.timeout), Duration::from_secs(20));
    let rig = Rig::new()
        .file("application.yaml", "new:\n  timeout: 10s\n")
        .file("application-test.yaml", "old:\n  timeout: 20s\n");
    let (app, h) = rig.builder();
    let c = app.configure().await.unwrap();
    assert_eq!(c.config().get(h.timeout), Duration::from_secs(20));
    assert!(
        c.config().legacy_key_uses()[0]
            .source
            .ends_with("application-test.yaml")
    );
}

#[tokio::test]
async fn both_spellings_in_the_environment_fail_even_when_equal() {
    let rig = Rig::new().env("NEW_TIMEOUT", "5s").env("OLD_TIMEOUT", "5s");
    let (app, _) = rig.builder();
    let e = app.configure().await.unwrap_err();
    let t = texts(&e);
    assert_eq!(t.len(), 1, "{t:?}");
    assert!(
        t[0].contains("key 'new.timeout'") && t[0].contains("OLD_TIMEOUT"),
        "{}",
        t[0]
    );
}

#[tokio::test]
async fn two_legacy_keys_of_one_setting_in_one_source_fail() {
    let rig = Rig::new().file("application.yaml", "old:\n  two: a\nolder:\n  two: b\n");
    let mut rig = rig;
    rig.claim = false;
    let (app, _) = rig.builder();
    let e = app.configure().await.unwrap_err();
    assert!(
        texts(&e)[0].contains("'old.two' and 'older.two'"),
        "{:?}",
        texts(&e)
    );
}

#[tokio::test]
async fn the_second_legacy_key_is_read_and_the_use_names_the_highest_source() {
    let rig = Rig::new()
        .file("application.yaml", "old:\n  two: first\n")
        .env("OLDER_TWO", "second");
    let mut rig = rig;
    rig.claim = false;
    let (app, h) = rig.builder();
    let c = app.configure().await.unwrap();
    assert_eq!(c.config().find(h.two).as_deref(), Some("second"));
    let uses: &[LegacyKeyUse] = c.config().legacy_key_uses();
    assert_eq!(uses.len(), 1);
    assert_eq!(uses[0].legacy_key, "older.two");
    assert_eq!(uses[0].source, "environment variable OLDER_TWO");
}

#[tokio::test]
async fn a_bad_value_under_a_legacy_key_is_reported_under_the_canonical_key() {
    let rig = Rig::new().file("application.yaml", "old:\n  timeout: soon\n");
    let (app, _) = rig.builder();
    let e = app.configure().await.unwrap_err();
    let t = texts(&e);
    assert_eq!(t.len(), 1, "{t:?}");
    assert!(
        t[0].contains("key 'new.timeout'") && t[0].contains("(legacy key old.timeout)"),
        "{}",
        t[0]
    );
}

// ---- secrets (item 13) --------------------------------------------------------------------------

#[tokio::test]
async fn a_secret_under_its_legacy_key_is_a_secret() {
    let rig = Rig::new().file("secrets.local.yaml", "old:\n  api-token: hunter2-acme\n");
    let (app, h) = rig.builder();
    let c = app.configure().await.unwrap();
    assert_eq!(c.config().find(h.token).unwrap().reveal(), "hunter2-acme");
    let st = c
        .config()
        .statuses()
        .iter()
        .find(|s| s.key == "new.api-token")
        .unwrap();
    assert!(st.secret && st.withheld && st.value.is_none() && st.from_legacy_key);
    assert!(!format!("{st:?}{:?}", c.config().legacy_key_uses()).contains("hunter2-acme"));
}

// ---- components (items 9 and 10) ----------------------------------------------------------------

#[tokio::test]
async fn unknown_keys_under_the_component_and_under_the_legacy_component_fail() {
    for (text, key) in [
        ("new:\n  nonsense: 1\n", "new.nonsense"),
        ("old:\n  nonsense: 1\n", "old.nonsense"),
    ] {
        let rig = Rig::new().file("application.yaml", text);
        let (app, _) = rig.builder();
        let e = app.configure().await.unwrap_err();
        let t = texts(&e);
        assert_eq!(t.len(), 1, "{t:?}");
        assert!(t[0].contains(&format!("key '{key}'")), "{}", t[0]);
    }
}

#[tokio::test]
async fn the_legacy_component_message_names_the_legacy_keys_it_reads() {
    let rig = Rig::new().file("application.yaml", "old:\n  nonsense: 1\n");
    let (app, _) = rig.builder();
    let t = texts(&app.configure().await.unwrap_err());
    assert!(
        t[0].contains("legacy component 'old'") && t[0].contains("old.base-url"),
        "{}",
        t[0]
    );
    assert!(!t[0].contains("new.base-url"), "{}", t[0]);
}

#[tokio::test]
async fn an_empty_mapping_at_the_legacy_component_is_not_reported() {
    let rig = Rig::new().file("application.yaml", "old:\n");
    let (app, _) = rig.builder();
    app.configure().await.unwrap();
    let rig = Rig::new().file("application.yaml", "old:\n  base-url:\n");
    let (app, _) = rig.builder();
    app.configure().await.unwrap();
}

#[tokio::test]
async fn without_a_legacy_claim_an_unknown_key_under_the_legacy_component_is_not_refused() {
    let mut rig = Rig::new().file("application.yaml", "old:\n  base-url: x\n  nonsense: 1\n");
    rig.claim = false;
    let (app, h) = rig.builder();
    let c = app.configure().await.unwrap();
    assert_eq!(c.config().find(h.url).as_deref(), Some("x"));
}

struct Claims(&'static str, &'static str, &'static str);
impl Module for Claims {
    type Declared = ();
    fn id(&self) -> ModuleId {
        ModuleId::of(self.0)
    }
    fn declare(self, d: &mut Declarations<'_>) {
        if !self.1.is_empty() {
            d.claim_component(self.1);
        }
        if !self.2.is_empty() {
            d.claim_legacy_component(self.2);
        }
    }
}

#[tokio::test]
async fn legacy_component_claims_are_checked() {
    let dir = tempfile::tempdir().unwrap();
    let env = Environment::from_pairs([("APP_ENV", "test")]);
    let configure = async |mods: &[(&'static str, &'static str, &'static str)]| {
        let mut app = AppBuilder::new(AppName::of("claims"))
            .config_dir(dir.path())
            .environment(env.clone());
        for (m, c, l) in mods {
            app.module(Claims(m, c, l));
        }
        texts(&app.configure().await.unwrap_err()).join("\n")
    };
    let t = configure(&[("a", "", "old"), ("b", "", "old")]).await;
    assert!(
        t.contains("legacy component 'old' is already claimed by module 'a'"),
        "{t}"
    );
    let t = configure(&[("a", "old", ""), ("b", "", "old")]).await;
    assert!(
        t.contains("legacy component 'old' is a component claimed by module 'a'"),
        "{t}"
    );
}

// ---- declaration errors (items 1 and 2) ---------------------------------------------------------

struct Decl(Vec<Setting<String, Optional>>);
impl Module for Decl {
    type Declared = ();
    fn id(&self) -> ModuleId {
        ModuleId::of("decl")
    }
    fn declare(self, d: &mut Declarations<'_>) {
        for s in self.0 {
            d.setting(s);
        }
    }
}

async fn declaration_problems(settings: Vec<Setting<String, Optional>>) -> Vec<String> {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppBuilder::new(AppName::of("decl-test"))
        .config_dir(dir.path())
        .environment(Environment::from_pairs([("APP_ENV", "test")]));
    app.module(Decl(settings));
    texts(&app.configure().await.unwrap_err())
}

#[tokio::test]
async fn declaration_errors_are_found_at_start_up() {
    const A: Setting<String, Optional> =
        Setting::new(Key::of("a.one"), "").with_legacy_keys(&[Key::of("a.one")]);
    let t = declaration_problems(vec![A]).await;
    assert!(t[0].contains("declares itself as its legacy key"), "{t:?}");

    const B: Setting<String, Optional> = Setting::new(Key::of("b.one"), "");
    const C: Setting<String, Optional> =
        Setting::new(Key::of("c.one"), "").with_legacy_keys(&[Key::of("b.one")]);
    let t = declaration_problems(vec![B, C]).await;
    assert!(
        t.iter()
            .any(|p| p
                .contains("legacy key 'b.one' is the key of a setting declared by module 'decl'")),
        "{t:?}"
    );
    let t = declaration_problems(vec![C, B]).await;
    assert!(
        t.iter()
            .any(|p| p.contains("legacy key 'b.one' is the key of a setting")),
        "{t:?}"
    );

    const D: Setting<String, Optional> =
        Setting::new(Key::of("d.one"), "").with_legacy_keys(&[Key::of("x.old")]);
    const E: Setting<String, Optional> =
        Setting::new(Key::of("e.one"), "").with_legacy_keys(&[Key::of("x.old")]);
    let t = declaration_problems(vec![D, E]).await;
    assert!(
        t.iter()
            .any(|p| p.contains("legacy key 'x.old' is already a legacy key of 'd.one'")),
        "{t:?}"
    );

    // the environment variable of a legacy key is the variable of another key
    const F: Setting<String, Optional> = Setting::new(Key::of("f.one-two"), "");
    const G: Setting<String, Optional> =
        Setting::new(Key::of("g.one"), "").with_legacy_keys(&[Key::of("f.one_two")]);
    let t = declaration_problems(vec![F, G]).await;
    assert!(
        t.iter()
            .any(|p| p.contains("reads environment variable F_ONE_TWO")),
        "{t:?}"
    );
}

// ---- the warning (item 7) -----------------------------------------------------------------------

#[tokio::test]
async fn one_warning_per_setting_however_many_sources_and_never_the_value() {
    let cap = Capture::default();
    let _guard = subscriber::set_default(cap.clone());
    let rig = Rig::new()
        .file(
            "application.yaml",
            "old:\n  timeout: 10s\n  api-token: s3cret-acme\n",
        )
        .file("application-test.yaml", "old:\n  timeout: 20s\n")
        .env("OLD_TIMEOUT", "30s");
    let (app, _) = rig.builder();
    app.configure().await.unwrap();
    let w = cap.legacy_warnings();
    assert_eq!(w.len(), 2, "{w:?}");
    assert!(
        w[0].starts_with("old.timeout|new.timeout|environment variable OLD_TIMEOUT"),
        "{w:?}"
    );
    assert!(w[1].starts_with("old.api-token|new.api-token|"), "{w:?}");
    assert!(!cap.all_text().contains("s3cret-acme"));
}

#[tokio::test]
async fn no_warning_when_nothing_is_legacy_and_none_when_start_up_fails() {
    let cap = Capture::default();
    let _guard = subscriber::set_default(cap.clone());
    let rig = Rig::new().file("application.yaml", "new:\n  timeout: 20s\n");
    let (app, _) = rig.builder();
    app.configure().await.unwrap();
    assert!(cap.legacy_warnings().is_empty());

    let rig = Rig::new().file("application.yaml", "old:\n  timeout: 20s\n  nonsense: 1\n");
    let (app, _) = rig.builder();
    app.configure().await.unwrap_err();
    assert!(
        cap.legacy_warnings().is_empty(),
        "a failed start-up logs no legacy warning"
    );
}

// ---- the schema (item 12) -----------------------------------------------------------------------

#[tokio::test]
async fn the_schema_lists_legacy_keys_and_variables() {
    let rig = Rig::new();
    let (app, _) = rig.builder();
    let schemas = app.setting_schemas();
    let url = schemas.iter().find(|s| s.key == "new.base-url").unwrap();
    assert_eq!(url.legacy_keys, ["old.base-url"]);
    assert_eq!(url.legacy_envs, ["OLD_BASE_URL"]);
    let plain = schemas.iter().find(|s| s.key == "new.plain").unwrap();
    assert!(plain.legacy_keys.is_empty() && plain.legacy_envs.is_empty());
    let json = serde_json::to_value(plain).unwrap();
    assert!(json.get("legacyKeys").is_none());
    let json = serde_json::to_value(url).unwrap();
    assert_eq!(json["legacyKeys"][0], "old.base-url");
}

#[tokio::test]
async fn config_schema_shows_the_also_read_as_column_only_when_a_setting_has_one() {
    let run = |app: &AppBuilder, args: Vec<String>| {
        let mut out = Vec::new();
        app.run_declaration_command("config-schema", args, &mut out)
            .unwrap();
        String::from_utf8(out).unwrap()
    };
    let rig = Rig::new();
    let (app, _) = rig.builder();
    let table = run(&app, vec![]);
    let header = table.lines().next().unwrap();
    assert!(header.ends_with("MODULE  ALSO READ AS"), "{header}");
    let row = table
        .lines()
        .find(|l| l.starts_with("new.base-url"))
        .unwrap();
    assert!(row.ends_with("old.base-url"), "{row}");
    let row = table.lines().find(|l| l.starts_with("new.two")).unwrap();
    assert!(row.ends_with("old.two,older.two"), "{row}");
    let json: serde_json::Value =
        serde_json::from_str(&run(&app, vec!["--json".to_owned()])).unwrap();
    let entry = json["settings"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["key"] == "new.timeout")
        .unwrap();
    assert_eq!(entry["legacyKeys"][0], "old.timeout");
    assert_eq!(entry["legacyEnvs"][0], "OLD_TIMEOUT");

    // a configuration without legacy keys keeps its table as it was
    let dir = tempfile::tempdir().unwrap();
    let mut plain = AppBuilder::new(AppName::of("plain")).config_dir(dir.path());
    plain.module(Decl(vec![PLAIN]));
    let table = run(&plain, vec![]);
    assert!(!table.contains("ALSO READ AS"), "{table}");
}
