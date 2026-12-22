//! `conformance/config/config.json` (core contract section 4, as amended by the env-files contract).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use std::collections::BTreeMap;
use std::fs;
use std::time::Duration;

use serde_json::{Value, json};
use seroni_conformance::json;
use seroni_core::config::{
    ComponentClaim, Config, ConfigEnum, Environment, Key, KeyRules, RemovedKey, Setting,
    SettingType, env_name,
};
use seroni_core::{AppBuilder, AppName, Declarations, Module, ModuleId, Secret};

#[derive(Debug, Clone, Copy, PartialEq)]
enum Mode {
    Fast,
    SlowStart,
}

impl ConfigEnum for Mode {
    const VALUES: &'static [Self] = &[Mode::Fast, Mode::SlowStart];
    fn name(self) -> &'static str {
        match self {
            Mode::Fast => "FAST",
            Mode::SlowStart => "SLOW_START",
        }
    }
}

trait Normalise {
    fn normalise(&self) -> Value;
}
impl Normalise for String {
    fn normalise(&self) -> Value {
        json!(self)
    }
}
impl Normalise for i32 {
    fn normalise(&self) -> Value {
        json!(self)
    }
}
impl Normalise for i64 {
    fn normalise(&self) -> Value {
        json!(self)
    }
}
impl Normalise for bool {
    fn normalise(&self) -> Value {
        json!(self)
    }
}
impl Normalise for Duration {
    fn normalise(&self) -> Value {
        json!(self.as_nanos().to_string())
    }
}
impl Normalise for Vec<String> {
    fn normalise(&self) -> Value {
        json!(self)
    }
}
impl Normalise for Secret {
    fn normalise(&self) -> Value {
        json!(self.reveal())
    }
}
impl Normalise for Mode {
    fn normalise(&self) -> Value {
        json!(self.name())
    }
}

fn leak(s: &str) -> &'static str {
    Box::leak(s.to_owned().into_boxed_str())
}

type Reader = Box<dyn Fn(&Config) -> Value>;

/// Declares one setting of type `T` and returns a reader of its normalised value.
fn declare<T: SettingType + Normalise>(
    d: &mut Declarations<'_>,
    key: Key,
    default: Option<T::Const>,
    required: bool,
    legacy: &'static [Key],
) -> Reader {
    let base = Setting::<T>::new(key, "vector").with_legacy_keys(legacy);
    match (default, required) {
        (Some(c), _) => {
            let h = d.setting(base.default(c));
            Box::new(move |cfg| cfg.get(h).normalise())
        }
        (None, true) => {
            let h = d.setting(base.required());
            Box::new(move |cfg| cfg.get(h).normalise())
        }
        (None, false) => {
            let h = d.setting(base);
            Box::new(move |cfg| cfg.find(h).map_or(Value::Null, |v| v.normalise()))
        }
    }
}

fn declare_from(d: &mut Declarations<'_>, decl: &Value) -> Reader {
    let key = Key::parse(leak(decl["key"].as_str().unwrap())).unwrap();
    let required = decl["required"].as_bool().unwrap_or(false);
    let legacy: &'static [Key] = Box::leak(
        decl["legacyKeys"]
            .as_array()
            .map(|keys| {
                keys.iter()
                    .map(|k| Key::parse(leak(k.as_str().unwrap())).unwrap())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
            .into_boxed_slice(),
    );
    let def = &decl["default"];
    match decl["type"].as_str().unwrap() {
        "string" => declare::<String>(d, key, def.as_str().map(leak), required, legacy),
        "integer" => declare::<i32>(
            d,
            key,
            def.as_i64().map(|n| i32::try_from(n).unwrap()),
            required,
            legacy,
        ),
        "long" => declare::<i64>(d, key, def.as_i64(), required, legacy),
        "boolean" => declare::<bool>(d, key, def.as_bool(), required, legacy),
        "duration" => declare::<Duration>(
            d,
            key,
            decl["defaultMillis"].as_u64().map(Duration::from_millis),
            required,
            legacy,
        ),
        "stringList" => {
            let def: Option<&'static [&'static str]> = def.as_array().map(|items| {
                let v: Vec<&'static str> =
                    items.iter().map(|i| leak(i.as_str().unwrap())).collect();
                &*Box::leak(v.into_boxed_slice())
            });
            declare::<Vec<String>>(d, key, def, required, legacy)
        }
        "secret" => declare::<Secret>(d, key, None, required, legacy),
        "enum" => declare::<Mode>(
            d,
            key,
            def.as_str()
                .map(|n| *Mode::VALUES.iter().find(|m| m.name() == n).unwrap()),
            required,
            legacy,
        ),
        other => panic!("unknown type {other}"),
    }
}

/// One module declaring a run of the scenario's declarations.
struct Dyn {
    id: ModuleId,
    decls: Vec<Value>,
}

impl Module for Dyn {
    type Declared = Vec<(String, Reader)>;
    fn id(&self) -> ModuleId {
        self.id
    }
    fn declare(self, d: &mut Declarations<'_>) -> Self::Declared {
        self.decls
            .iter()
            .map(|decl| {
                (
                    decl["key"].as_str().unwrap().to_owned(),
                    declare_from(d, decl),
                )
            })
            .collect()
    }
}

/// What a scenario loads: its files, defaults and rules.
#[derive(Default)]
struct Scenario<'a> {
    files: Vec<(String, String)>,
    defaults: Vec<(String, String)>,
    rules: Option<&'a Value>,
}

fn key_rules(rules: Option<&Value>) -> KeyRules {
    let Some(rules) = rules else {
        return KeyRules::none();
    };
    let claims = |name: &str| -> Vec<ComponentClaim> {
        rules[name]
            .as_array()
            .into_iter()
            .flatten()
            .map(|c| ComponentClaim {
                module: c["module"].as_str().unwrap().to_owned(),
                component: c["component"].as_str().unwrap().to_owned(),
            })
            .collect()
    };
    KeyRules {
        removed: rules["removed"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|r| {
                RemovedKey::new(
                    r["pattern"].as_str().unwrap(),
                    r["module"].as_str().unwrap(),
                    r["movedTo"].as_str().unwrap(),
                )
            })
            .collect(),
        claims: claims("claims"),
        legacy_claims: claims("legacyClaims"),
    }
}

/// Configures an application from a scenario: the values read back and the warnings, or every
/// problem.
async fn run(
    env: &BTreeMap<String, String>,
    scenario: &Scenario<'_>,
    decls: &[Value],
) -> Result<(Value, Vec<String>), Vec<String>> {
    let dir = tempfile::tempdir().unwrap();
    for (name, text) in &scenario.files {
        let path = dir.path().join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    let mut app = AppBuilder::new(AppName::of("vectors"))
        .key_rules(key_rules(scenario.rules))
        .config_dir(dir.path())
        .defaults(scenario.defaults.clone())
        .environment(Environment::from_pairs(env.clone()));
    // Consecutive declarations of one module go to one module, in order.
    let mut readers = Vec::new();
    let mut i = 0;
    while i < decls.len() {
        let module = decls[i]["module"].as_str().unwrap();
        let group: Vec<Value> = decls[i..]
            .iter()
            .take_while(|d| d["module"] == module)
            .cloned()
            .collect();
        i += group.len();
        readers.extend(app.module(Dyn {
            id: ModuleId::of(leak(module)),
            decls: group,
        }));
    }
    // The vector names files relative to the configuration directory.
    let prefix = format!("{}/", dir.path().display());
    match app.configure().await {
        Ok(c) => {
            let mut values = serde_json::Map::new();
            for (key, read) in &readers {
                values.insert(key.clone(), read(c.config()));
            }
            let warnings = c
                .config()
                .warnings()
                .iter()
                .map(|w| w.replace(&prefix, ""))
                .collect();
            Ok((Value::Object(values), warnings))
        }
        Err(e) => Err(e
            .problems()
            .iter()
            .map(|p| p.to_string().replace(&prefix, ""))
            .collect()),
    }
}

fn env_of(v: &Value) -> BTreeMap<String, String> {
    v.as_object()
        .into_iter()
        .flatten()
        .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
        .collect()
}

#[test]
fn environment_names_match_the_vector() {
    for case in json("config/config.json")["envNames"].as_array().unwrap() {
        let key = case["key"].as_str().unwrap();
        assert_eq!(env_name(key), case["env"].as_str().unwrap(), "{key}");
    }
}

#[tokio::test]
async fn value_parsing_matches_the_vector() {
    for case in json("config/config.json")["values"].as_array().unwrap() {
        let ty = case["type"].as_str().unwrap();
        let text = case["text"].as_str().unwrap();
        let decl = json!({ "module": "v", "key": "v.x", "type": ty });
        let env = BTreeMap::from([("V_X".to_owned(), text.to_owned())]);
        match run(&env, &Scenario::default(), &[decl]).await {
            Ok((values, _)) => assert_eq!(values["v.x"], case["value"], "{ty} {text:?}"),
            Err(problems) => {
                let expected = case["error"]
                    .as_str()
                    .unwrap_or_else(|| panic!("{ty} {text:?} failed: {problems:?}"));
                let prefix = "module 'v': key 'v.x' (from environment variable V_X): expected ";
                let line = &problems[0];
                let rest = line
                    .strip_prefix(prefix)
                    .unwrap_or_else(|| panic!("{line}"));
                let describe = rest.split(", found '").next().unwrap();
                assert_eq!(describe, expected, "{ty} {text:?}");
                assert_eq!(problems.len(), 1);
            }
        }
    }
}

#[tokio::test]
async fn scenarios_match_the_vector() {
    for case in json("config/config.json")["scenarios"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let texts = |key: &str| -> Vec<(String, String)> {
            case.get(key)
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
                .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
                .collect()
        };
        let scenario = Scenario {
            files: texts("files"),
            defaults: texts("defaults"),
            rules: case.get("rules"),
        };
        let result = run(
            &env_of(case.get("env").unwrap_or(&Value::Null)),
            &scenario,
            case["declarations"].as_array().unwrap(),
        )
        .await;
        match (result, case.get("values"), case.get("problems")) {
            (Ok((values, warnings)), Some(expected), None) => {
                assert_eq!(&values, expected, "{name}");
                if let Some(expected) = case.get("warnings") {
                    assert_eq!(json!(warnings), *expected, "{name}: warnings");
                }
            }
            (Err(problems), None, Some(expected)) => {
                assert_eq!(json!(problems), *expected, "{name}");
            }
            (got, _, _) => panic!("{name}: the vector and Rust disagree on success: {got:?}"),
        }
    }
}
