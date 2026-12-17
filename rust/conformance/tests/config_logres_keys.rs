//! `conformance/config/logres-keys.json` (config-and-code contract sections 3.5 and 8a): the
//! integration module's settings are `logres.*` with `flowcatalyst.*` as legacy keys, and how the
//! two spellings resolve through the real loader with the framework's key rules.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use seroni_conformance::json;
use seroni_core::config::{ComponentClaim, Config, Environment};
use seroni_core::{AppBuilder, AppName};
use seroni_logres::{LogresSettings, LogresSettingsDeclared};
use tracing::field::{Field, Visit};
use tracing::span::{Attributes, Id, Record};
use tracing::{Event, Level, Metadata, Subscriber, subscriber};

const VECTOR: &str = "config/logres-keys.json";

/// Cases the Rust loader cannot honour because of a real difference, by name, with what Rust does.
/// Each is run anyway and asserted to do exactly that, so the day the difference goes the case
/// moves back into the vector's own expectation (the test fails until it is removed here).
const NOT_HONOURED: &[(&str, &str)] = &[(
    "a value out of range under the legacy spelling is a problem under the canonical key",
    "the Rust loader checks no ranges (contract section 3: ranges are checked by the module that \
     reads the value, at its build); `flowcatalyst.timeout: 0s` loads as `logres.timeout` = 0s \
     with its warning",
)];

// ---- the declared settings ------------------------------------------------------------------

fn declared_builder(dir: &Path, env: &[(String, String)]) -> (AppBuilder, LogresSettingsDeclared) {
    let mut app = AppBuilder::new(AppName::of("orders"))
        .config_dir(dir)
        .environment(Environment::from_pairs(env.iter().cloned()));
    let h = app.module(LogresSettings);
    (app, h)
}

/// A duration display (`PT1H30M`, `PT0.5S`) as decimal nanoseconds, the vector's form.
fn iso_nanos(text: &str) -> String {
    let rest = text.strip_prefix("PT").unwrap_or_else(|| panic!("{text}"));
    let mut nanos: u128 = 0;
    let mut number = String::new();
    for c in rest.chars() {
        if c.is_ascii_digit() || c == '.' {
            number.push(c);
            continue;
        }
        let (whole, frac) = number.split_once('.').unwrap_or((&number, ""));
        let whole: u128 = whole.parse().unwrap();
        let frac_nanos: u128 = format!("{frac:0<9}")[..9].parse().unwrap();
        let unit: u128 = match c {
            'H' => 3_600_000_000_000,
            'M' => 60_000_000_000,
            'S' => 1_000_000_000,
            other => panic!("duration unit {other} in {text}"),
        };
        nanos += whole * unit + frac_nanos * unit / 1_000_000_000;
        number.clear();
    }
    nanos.to_string()
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Row {
    key: String,
    legacy_key: Vec<String>,
    env: String,
    legacy_env: Vec<String>,
    typ: String,
    default: Option<String>,
    secret: bool,
}

fn type_word(describe: &str, secret: bool) -> String {
    if secret {
        return "secret".to_owned();
    }
    match describe {
        "a URI" => "uri".to_owned(),
        "a string" => "string".to_owned(),
        "true or false" => "boolean".to_owned(),
        d if d.starts_with("a duration") => "duration".to_owned(),
        other => format!("?{other}"),
    }
}

#[test]
fn the_modules_settings_are_exactly_the_vectors_keys() {
    let v = json(VECTOR);
    let dir = tempfile::tempdir().unwrap();
    let (app, _) = declared_builder(dir.path(), &[]);
    let snapshot = app.declared_snapshot();

    let got: BTreeSet<Row> = snapshot
        .settings
        .iter()
        .filter(|s| s.module == "flowcatalyst")
        .map(|s| Row {
            key: s.key.clone(),
            legacy_key: s.legacy_keys.clone(),
            env: s.env.clone(),
            legacy_env: s.legacy_envs.clone(),
            typ: type_word(&s.value_type, s.secret),
            default: s.default.as_ref().map(|d| {
                if type_word(&s.value_type, s.secret) == "duration" {
                    iso_nanos(d)
                } else {
                    d.clone()
                }
            }),
            secret: s.secret,
        })
        .collect();
    let want: BTreeSet<Row> = v["keys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|k| Row {
            key: k["key"].as_str().unwrap().to_owned(),
            legacy_key: vec![k["legacyKey"].as_str().unwrap().to_owned()],
            env: k["env"].as_str().unwrap().to_owned(),
            legacy_env: vec![k["legacyEnv"].as_str().unwrap().to_owned()],
            typ: k["type"].as_str().unwrap().to_owned(),
            default: k.get("default").and_then(Value::as_str).map(str::to_owned),
            secret: k["secret"].as_bool().unwrap(),
        })
        .collect();
    let missing: Vec<_> = want.difference(&got).collect();
    let extra: Vec<_> = got.difference(&want).collect();
    assert!(
        missing.is_empty() && extra.is_empty(),
        "the module lacks {missing:#?}\nthe module declares beyond the vector {extra:#?}"
    );
    assert_eq!(got.len(), 24);

    assert_eq!(v["moduleId"], "flowcatalyst");
    let claims = |list: &[ComponentClaim]| -> Vec<(String, String)> {
        list.iter()
            .map(|c| (c.module.clone(), c.component.clone()))
            .collect()
    };
    assert_eq!(
        claims(&snapshot.claimed_components)
            .into_iter()
            .filter(|(m, _)| m == "flowcatalyst")
            .collect::<Vec<_>>(),
        [(
            "flowcatalyst".to_owned(),
            v["component"].as_str().unwrap().to_owned()
        )]
    );
    assert_eq!(
        claims(&snapshot.claimed_legacy_components),
        [(
            "flowcatalyst".to_owned(),
            v["legacyComponent"].as_str().unwrap().to_owned()
        )]
    );
    println!(
        "{VECTOR}: the module declares exactly the vector's {} keys",
        got.len()
    );
}

// ---- a capture of the framework's log -------------------------------------------------------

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
    /// The WARN events that name a legacy key, as `(legacyKey, key, source)`.
    fn legacy_warnings(&self) -> Vec<(String, String, String)> {
        let field = |f: &[(String, String)], n: &str| {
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
                (
                    field(f, "legacy_key"),
                    field(f, "key"),
                    vector_source(&field(f, "source")),
                )
            })
            .collect()
    }
    fn all_text(&self) -> String {
        format!("{:?}", self.events.lock().unwrap())
    }
}

/// The vector names a source by its file name or the word `environment`.
fn vector_source(source: &str) -> String {
    if source.starts_with("environment variable ") {
        return "environment".to_owned();
    }
    Path::new(source)
        .file_name()
        .map_or_else(|| source.to_owned(), |n| n.to_string_lossy().into_owned())
}

// ---- the cases ------------------------------------------------------------------------------

/// Flat dotted keys as nested YAML, one scalar each (a JSON string is a YAML double-quoted one).
fn write_nested(path: &Path, keys: &serde_json::Map<String, Value>) {
    #[derive(Default)]
    struct Node {
        leaf: Option<String>,
        children: BTreeMap<String, Node>,
    }
    let mut root = Node::default();
    for (k, v) in keys {
        let mut node = &mut root;
        for part in k.split('.') {
            node = node.children.entry(part.to_owned()).or_default();
        }
        node.leaf = Some(v.as_str().unwrap().to_owned());
    }
    fn emit(node: &Node, indent: &str, out: &mut String) {
        for (name, child) in &node.children {
            match &child.leaf {
                Some(v) => {
                    out.push_str(&format!("{indent}{name}: {}\n", Value::String(v.clone())));
                }
                None => {
                    out.push_str(&format!("{indent}{name}:\n"));
                    emit(child, &format!("{indent}  "), out);
                }
            }
        }
    }
    let mut text = String::new();
    emit(&root, "", &mut text);
    fs::write(path, text).unwrap();
}

/// The resolved value of a canonical key as the vector writes it; `None` when it has none.
fn value_text(c: &Config, h: &LogresSettingsDeclared, key: &str) -> Option<String> {
    let nanos = |d: Duration| d.as_nanos().to_string();
    match key {
        "logres.enabled" => Some(c.get(h.enabled).to_string()),
        "logres.base-url" => c.find(h.base_url).map(|u| u.as_str().to_owned()),
        "logres.application" => c.find(h.application),
        "logres.client-id" => c.find(h.client_id),
        "logres.client-secret" => c.find(h.client_secret).map(|s| s.reveal().to_owned()),
        "logres.timeout" => Some(nanos(c.get(h.timeout))),
        "logres.subscription-target-base-url" => c
            .find(h.subscription_target_base_url)
            .map(|u| u.as_str().to_owned()),
        "logres.sync.on-boot" => Some(c.get(h.sync_on_boot).to_string()),
        "logres.outbox.stale-after" => Some(nanos(c.get(h.outbox_stale_after))),
        "logres.receivers.enabled" => Some(c.get(h.receivers_enabled).to_string()),
        "logres.receivers.path" => Some(c.get(h.receivers_path)),
        "logres.receivers.signing-secret" => c
            .find(h.receivers_signing_secret)
            .map(|s| s.reveal().to_owned()),
        "logres.receivers.bearer-token" => c
            .find(h.receivers_bearer_token)
            .map(|s| s.reveal().to_owned()),
        "logres.receivers.dispatch.signing-secret" => c
            .find(h.receivers_dispatch_signing_secret)
            .map(|s| s.reveal().to_owned()),
        "logres.receivers.dispatch.bearer-token" => c
            .find(h.receivers_dispatch_bearer_token)
            .map(|s| s.reveal().to_owned()),
        "logres.receivers.scheduled-jobs.signing-secret" => c
            .find(h.receivers_scheduled_jobs_signing_secret)
            .map(|s| s.reveal().to_owned()),
        "logres.receivers.scheduled-jobs.bearer-token" => c
            .find(h.receivers_scheduled_jobs_bearer_token)
            .map(|s| s.reveal().to_owned()),
        "logres.receivers.require-signature" => {
            Some(c.get(h.receivers_require_signature).to_string())
        }
        "logres.receivers.dispatch-timeout" => Some(nanos(c.get(h.receivers_dispatch_timeout))),
        "logres.receivers.job-timeout" => Some(nanos(c.get(h.receivers_job_timeout))),
        "logres.receivers.job-lock-lease" => Some(nanos(c.get(h.receivers_job_lock_lease))),
        "logres.receivers.completion-retry-delay" => {
            Some(nanos(c.get(h.receivers_completion_retry_delay)))
        }
        "logres.receivers.once-retention" => Some(nanos(c.get(h.receivers_once_retention))),
        "logres.receivers.once-purge-interval" => {
            Some(nanos(c.get(h.receivers_once_purge_interval)))
        }
        other => panic!("the vector names a key the runner does not know: {other}"),
    }
}

fn strings(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .map(|a| a.iter().map(|s| s.as_str().unwrap().to_owned()).collect())
        .unwrap_or_default()
}

/// Runs one case; returns what is wrong with Rust's answer, empty when it is as the vector says.
async fn run_case(case: &Value) -> Vec<String> {
    let mut wrong = Vec::new();
    let dir = tempfile::tempdir().unwrap();
    for f in case
        .get("files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        write_nested(
            &dir.path().join(f["name"].as_str().unwrap()),
            f["keys"].as_object().unwrap(),
        );
    }
    let mut env = vec![("APP_ENV".to_owned(), "test".to_owned())];
    for (k, val) in case["environment"].as_object().unwrap() {
        env.push((k.clone(), val.as_str().unwrap().to_owned()));
    }
    let cap = Capture::default();
    let _guard = subscriber::set_default(cap.clone());
    let (app, handles) = declared_builder(dir.path(), &env);
    let result = app.configure().await;
    let expect = &case["expect"];

    if let Some(problems) = expect.get("problems").and_then(Value::as_array) {
        let Err(e) = result else {
            return vec![format!("start-up succeeded, want problems {problems:?}")];
        };
        let got: Vec<String> = e
            .problems()
            .iter()
            .map(|p| format!("{} {}", p.key().unwrap_or(""), p.message()))
            .collect();
        if got.len() != problems.len() {
            wrong.push(format!(
                "{} problems, want {}: {got:?}",
                got.len(),
                problems.len()
            ));
        }
        for want in problems {
            let keys = strings(want.get("keys"));
            let found = e.problems().iter().any(|p| {
                let text = format!("{} {}", p.key().unwrap_or(""), p.message());
                p.key() == Some(keys[0].as_str()) && keys[1..].iter().all(|k| text.contains(k))
            });
            if !found {
                wrong.push(format!("no problem names {keys:?}: {got:?}"));
            }
        }
        if !cap.legacy_warnings().is_empty() {
            wrong.push("a failed start-up logged a legacy warning".to_owned());
        }
        return wrong;
    }

    let configured = match result {
        Ok(c) => c,
        Err(e) => return vec![format!("start-up failed: {e}")],
    };
    let cfg = configured.config();
    for (key, want) in expect["values"].as_object().into_iter().flatten() {
        let got = value_text(cfg, &handles, key);
        if got.as_deref() != want.as_str() {
            wrong.push(format!("{key} = {got:?}, want {want}"));
        }
    }
    for key in strings(expect.get("unset")) {
        if let Some(got) = value_text(cfg, &handles, &key) {
            wrong.push(format!(
                "{key} has a value ({} characters), want none",
                got.len()
            ));
        }
    }
    let want_warnings: Vec<(String, String, String)> = expect["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| {
            (
                w["legacyKey"].as_str().unwrap().to_owned(),
                w["key"].as_str().unwrap().to_owned(),
                w["source"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    if cap.legacy_warnings() != want_warnings {
        wrong.push(format!(
            "warnings {:?}, want {want_warnings:?}",
            cap.legacy_warnings()
        ));
    }
    // A secret's value is in no warning, no settings report and no use of a legacy key.
    let mut texts = vec![cap.all_text(), format!("{:?}", cfg.legacy_key_uses())];
    texts.extend(cfg.statuses().iter().map(|s| format!("{s:?}")));
    for key in strings(expect.get("secrets")) {
        let secret = value_text(cfg, &handles, &key).unwrap();
        for s in cfg.statuses().iter().filter(|s| s.key == key) {
            if !(s.secret && s.withheld) {
                wrong.push(format!("{key} is not reported as a withheld secret"));
            }
        }
        if texts.iter().any(|t| t.contains(&secret)) {
            wrong.push(format!("the value of {key} is in a warning or the report"));
        }
    }
    wrong
}

#[tokio::test]
async fn the_legacy_keys_resolve_as_the_vector_says() {
    let v = json(VECTOR);
    let cases = v["cases"].as_array().unwrap();
    let mut ran = 0;
    let mut not_honoured = 0;
    let mut failures = Vec::new();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let wrong = run_case(case).await;
        ran += 1;
        match NOT_HONOURED.iter().find(|(n, _)| *n == name) {
            Some((_, what_rust_does)) => {
                not_honoured += 1;
                // pinned: the case must fail in exactly the way described, no other
                if wrong.is_empty() {
                    failures.push(format!(
                        "{name}: now passes; remove it from NOT_HONOURED ({what_rust_does})"
                    ));
                } else if wrong.len() != 1
                    || !wrong[0].starts_with("start-up succeeded, want problems")
                {
                    failures.push(format!(
                        "{name}: fails in a way NOT_HONOURED does not describe: {wrong:?}"
                    ));
                } else {
                    println!("{VECTOR}: not honoured: {name}: {what_rust_does} ({wrong:?})");
                }
            }
            None => {
                for w in wrong {
                    failures.push(format!("{name}: {w}"));
                }
            }
        }
    }
    println!(
        "{VECTOR}: ran {ran} of {} cases, {} honoured, {not_honoured} not honoured (see NOT_HONOURED)",
        cases.len(),
        ran - not_honoured
    );
    assert_eq!(ran, cases.len(), "every case ran");
    assert_eq!(ran, 23, "the vector has 23 cases");
    assert!(failures.is_empty(), "{failures:#?}");
}
