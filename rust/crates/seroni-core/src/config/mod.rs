//! Configuration (core contract section 4): declared settings, sources in a fixed order, typed
//! values read through the handles declaring returned, and instance sections.
//!
//! Sources, lowest to highest: the declaration's default; `config/application.yaml`, then
//! `config/application-{env}.yaml`; `config/secrets.local.yaml` when `APP_ENV` is `local` or
//! `test`; environment variables named after the key. `APP_ENV` defaults to `local`. Every problem
//! (malformed or missing values, duplicate declarations, two keys reading one environment
//! variable, instance sections) is collected into one start-up report.
//!
//! A setting can also be read under older spellings (legacy keys, config-and-code contract
//! section 8a): see [`Setting::with_legacy_keys`]. Each source is read on its own and a legacy
//! key in it is the canonical key in that source; one source giving two spellings of a setting
//! fails start-up; a legacy key that is used is reported once per setting through
//! [`Config::legacy_key_uses`] (the application logs it at `WARN` once configuration has
//! loaded).

mod duration;
mod instances;
mod key;
mod keyrules;
mod raw;
mod schema;
mod setting;
mod status;
mod types;

use std::any::Any;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::fmt;
use std::path::Path;
use std::sync::Arc;

pub use instances::{
    ConfiguredInstances, DriverSpec, InstanceConfig, InstanceSection, InstancesHandle, KeySpec,
    KeyType,
};
pub use key::{Key, KeyError, env_name};
pub use keyrules::{ComponentClaim, KeyRules, RemovedKey, framework_removed_keys};
pub use schema::{ConfigSchemaOutput, SectionSchema, SettingSchema};
pub use setting::{Optional, Present, Setting, SettingHandle};
pub use status::{
    ConfigUri, SettingState, SettingStatus, duration_iso8601, is_credential_key, strip_url,
};
pub use types::{ConfigEnum, NoDefault, SettingType};

pub(crate) use schema::{
    format_aligned_table, render_config_schema_json, render_config_schema_table,
    render_config_schema_yaml, section_schema_of, setting_schema_of, write_json_string,
};
pub(crate) use setting::{ErasedSetting, Resolved};

use crate::problem::Problem;
use raw::{Leaves, Raw, merge_leaf, read_yaml};

/// Where environment variables come from: the process, or a fixed map (tests). Variables are read
/// by exact name only; the environment is never listed.
#[derive(Clone, Default)]
pub struct Environment(Option<Arc<BTreeMap<String, String>>>);

impl Environment {
    /// The process environment.
    #[must_use]
    pub fn process() -> Self {
        Self(None)
    }

    /// A fixed set of variables, nothing else.
    #[must_use]
    pub fn from_pairs<K: Into<String>, V: Into<String>>(
        pairs: impl IntoIterator<Item = (K, V)>,
    ) -> Self {
        Self(Some(Arc::new(
            pairs
                .into_iter()
                .map(|(k, v)| (k.into(), v.into()))
                .collect(),
        )))
    }

    /// One variable, by exact name.
    #[must_use]
    pub fn get(&self, name: &str) -> Option<String> {
        match &self.0 {
            None => env::var(name).ok(),
            Some(map) => map.get(name).cloned(),
        }
    }
}

impl fmt::Debug for Environment {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.0 {
            None => f.write_str("Environment(process)"),
            Some(map) => write!(f, "Environment({} fixed variables)", map.len()),
        }
    }
}

/// The merged file sources and the environment.
pub(crate) struct Sources {
    pub(crate) leaves: Leaves,
    pub(crate) env: Environment,
}

/// One declaration with the module that made it.
pub(crate) struct Declared {
    pub(crate) module: String,
    pub(crate) setting: Box<dyn ErasedSetting>,
}

/// One declared instance section with the module that declared it.
pub(crate) struct DeclaredSection {
    pub(crate) module: String,
    pub(crate) section: InstanceSection,
}

/// A legacy key of a setting that a source gave (config-and-code contract section 8a, item 7):
/// one per setting however many sources used it. The value is never part of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyKeyUse {
    /// The module that declared the setting.
    pub module: String,
    /// The canonical key.
    pub key: String,
    /// The legacy spelling that was used.
    pub legacy_key: String,
    /// The highest-precedence source that gave the legacy spelling: the file path, or
    /// `environment variable NAME`.
    pub source: String,
}

/// Resolved configuration: typed values for declared settings and checked instance sections.
/// Values do not change while running.
pub struct Config {
    environment: String,
    values: HashMap<&'static str, Box<dyn Any + Send + Sync>>,
    secrets: Vec<&'static str>,
    sections: HashMap<&'static str, ConfiguredInstances>,
    statuses: Vec<SettingStatus>,
    legacy_uses: Vec<LegacyKeyUse>,
}

impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut keys: Vec<&&str> = self.values.keys().collect();
        keys.sort();
        f.debug_struct("Config")
            .field("environment", &self.environment)
            .field("keys", &keys)
            .field("secret_keys", &self.secrets)
            .finish_non_exhaustive()
    }
}

impl Config {
    /// `APP_ENV`, default `local`.
    #[must_use]
    pub fn environment(&self) -> &str {
        &self.environment
    }

    /// Reads a setting that always has a value (it has a default or is required).
    #[must_use]
    pub fn get<T: SettingType>(&self, handle: SettingHandle<T, Present>) -> T {
        #[expect(
            clippy::expect_used,
            reason = "a Present handle comes from declaring the setting, and configure only succeeds when every \
                      declared setting with a default or marked required has a value of its type"
        )]
        self.lookup(handle.key)
            .expect("a declared setting with a default or marked required has a value")
    }

    /// Reads an optional setting.
    #[must_use]
    pub fn find<T: SettingType>(&self, handle: SettingHandle<T, Optional>) -> Option<T> {
        self.lookup(handle.key)
    }

    fn lookup<T: SettingType>(&self, key: Key) -> Option<T> {
        self.values
            .get(key.as_str())
            .and_then(|v| v.downcast_ref::<T>())
            .cloned()
    }

    /// The instances of a declared section.
    #[must_use]
    pub fn instances(&self, handle: InstancesHandle) -> &ConfiguredInstances {
        static EMPTY: ConfiguredInstances = ConfiguredInstances::EMPTY;
        self.sections.get(handle.section).unwrap_or(&EMPTY)
    }

    /// Safe status snapshots of every declared setting, in declaration order (admin contract
    /// section 10).
    #[must_use]
    pub fn statuses(&self) -> &[SettingStatus] {
        &self.statuses
    }

    /// The legacy keys that were used, one per setting, in declaration order (config-and-code
    /// contract section 8a). The application logs each at `WARN` before any module is built.
    #[must_use]
    pub fn legacy_key_uses(&self) -> &[LegacyKeyUse] {
        &self.legacy_uses
    }
}

/// Loads and validates configuration with key rules. Every problem is returned.
pub(crate) fn load(
    directory: &Path,
    environment: &Environment,
    declarations: &[Declared],
    sections: &[DeclaredSection],
    rules: &KeyRules,
) -> Result<Config, Vec<Problem>> {
    let mut problems = Vec::new();
    let env_name_value = environment
        .get("APP_ENV")
        .filter(|e| !e.trim().is_empty())
        .unwrap_or_else(|| "local".to_owned());

    let mut file_names = vec![
        "application.yaml".to_owned(),
        format!("application-{env_name_value}.yaml"),
    ];
    if env_name_value == "local" || env_name_value == "test" {
        file_names.push("secrets.local.yaml".to_owned());
    }
    // Each file is read on its own (config-and-code contract section 8a, item 4).
    let layers: Vec<Leaves> = file_names
        .iter()
        .map(|name| {
            let mut own = Leaves::new();
            read_yaml(&directory.join(name), &mut own, &mut problems);
            own
        })
        .collect();

    let mut declared_by: BTreeMap<String, String> = BTreeMap::new();
    let mut accepted: Vec<&Declared> = Vec::new();
    for d in declarations {
        let key = d.setting.key();
        if let Some(first) = declared_by.get(key.as_str()) {
            problems.push(Problem::new(
                Some(&d.module),
                Some(key.as_str()),
                format!("declared twice (first by module '{first}')"),
            ));
            continue;
        }
        declared_by.insert(key.as_str().to_owned(), d.module.clone());
        accepted.push(d);
    }

    // Legacy keys: each is the spelling of one setting only, and never the key of another.
    let mut legacy_owner: BTreeMap<String, (&'static str, String)> = BTreeMap::new();
    for d in &accepted {
        let key = d.setting.key();
        for lk in d.setting.legacy_keys() {
            let lk = lk.as_str();
            if lk == key.as_str() {
                problems.push(Problem::new(
                    Some(&d.module),
                    Some(key.as_str()),
                    "declares itself as its legacy key",
                ));
            } else if let Some(module) = declared_by.get(lk) {
                problems.push(Problem::new(
                    Some(&d.module),
                    Some(key.as_str()),
                    format!(
                        "legacy key '{lk}' is the key of a setting declared by module '{module}'"
                    ),
                ));
            } else if let Some((owner, module)) = legacy_owner.get(lk) {
                problems.push(Problem::new(
                    Some(&d.module),
                    Some(key.as_str()),
                    format!(
                        "legacy key '{lk}' is already a legacy key of '{owner}' (module '{module}')"
                    ),
                ));
            } else {
                legacy_owner.insert(lk.to_owned(), (key.as_str(), d.module.clone()));
            }
        }
    }
    let legacy_declared: BTreeMap<String, String> = legacy_owner
        .iter()
        .map(|(lk, (_, module))| (lk.clone(), module.clone()))
        .collect();
    let with_legacy: HashSet<&'static str> = legacy_owner.values().map(|(c, _)| *c).collect();

    // The layers, lowest precedence first, with legacy spellings read as the canonical key.
    let mut used: HashMap<&str, Vec<(String, String)>> = HashMap::new();
    let mut leaves = Leaves::new();
    for own in layers {
        let mut given: BTreeMap<&'static str, Vec<String>> = BTreeMap::new();
        for (key, leaf) in &own {
            if leaf.value.is_none() {
                continue;
            }
            let canonical = match legacy_owner.get(key) {
                Some((c, _)) => Some(*c),
                None => with_legacy.get(key.as_str()).copied(),
            };
            if let Some(canonical) = canonical {
                given.entry(canonical).or_default().push(key.clone());
            }
        }
        let mut clash: HashSet<&'static str> = HashSet::new();
        for (canonical, mut spellings) in given {
            if spellings.len() < 2 {
                continue;
            }
            // the canonical key first, so the text reads the same however the file is ordered
            spellings.sort_by_key(|k| k != canonical);
            clash.insert(canonical);
            let module = declared_by.get(canonical).map(String::as_str);
            let source = own
                .get(spellings[0].as_str())
                .map(|l| l.source.clone())
                .unwrap_or_default();
            let names: Vec<String> = spellings.iter().map(|k| format!("'{k}'")).collect();
            problems.push(
                Problem::new(
                    module,
                    Some(canonical),
                    format!(
                        "given under more than one spelling: {}; give it once, as '{canonical}'",
                        names.join(" and ")
                    ),
                )
                .with_source(source),
            );
        }
        for (mut key, mut leaf) in own {
            if let Some((canonical, _)) = legacy_owner.get(&key) {
                if leaf.value.is_none() || clash.contains(canonical) {
                    continue; // a null legacy key says nothing; a clash is already reported
                }
                used.entry(canonical)
                    .or_default()
                    .push((key.clone(), leaf.source.clone()));
                leaf.legacy = Some(key);
                key = (*canonical).to_owned();
            }
            merge_leaf(&mut leaves, key, leaf);
        }
    }

    // The environment: the canonical variable and the legacy variables are all read; two set is a
    // problem (item 6).
    for d in &accepted {
        let legacy = d.setting.legacy_keys();
        if legacy.is_empty() {
            continue;
        }
        let key = d.setting.key();
        let mut set: Vec<(&'static str, String)> = Vec::new();
        if environment.get(&key.env_name()).is_some() {
            set.push((key.as_str(), key.env_name()));
        }
        for lk in legacy {
            let var = lk.env_name();
            if environment.get(&var).is_some() {
                used.entry(key.as_str()).or_default().push((
                    lk.as_str().to_owned(),
                    format!("environment variable {var}"),
                ));
                set.push((lk.as_str(), var));
            }
        }
        if set.len() > 1 {
            let vars: Vec<&str> = set.iter().map(|(_, v)| v.as_str()).collect();
            let keys: Vec<String> = set.iter().map(|(k, _)| format!("'{k}'")).collect();
            problems.push(
                Problem::new(
                    Some(&d.module),
                    Some(key.as_str()),
                    format!(
                        "given under more than one spelling: environment variables {} (keys {}); set only '{key}'",
                        vars.join(" and "),
                        keys.join(" and ")
                    ),
                )
                .with_source("environment"),
            );
        }
    }

    let sources = Sources {
        leaves,
        env: environment.clone(),
    };

    let mut values: HashMap<&'static str, Box<dyn Any + Send + Sync>> = HashMap::new();
    let mut secrets = Vec::new();
    let mut statuses = Vec::new();
    for d in &accepted {
        if d.setting.is_secret() {
            secrets.push(d.setting.key().as_str());
        }
        if let Some(st) = resolve(d, &sources, &mut values, &mut problems) {
            statuses.push(st);
        }
    }
    let legacy_uses: Vec<LegacyKeyUse> = accepted
        .iter()
        .filter_map(|d| {
            let key = d.setting.key().as_str();
            let (legacy_key, source) = used.get(key)?.last()?;
            Some(LegacyKeyUse {
                module: d.module.clone(),
                key: key.to_owned(),
                legacy_key: legacy_key.clone(),
                source: source.clone(),
            })
        })
        .collect();

    check_environment_names(declarations, &sources.leaves, &mut problems);
    keyrules::check(
        rules,
        &declared_by,
        &legacy_declared,
        &sources,
        &mut problems,
    );

    let mut configured = HashMap::new();
    let mut seen_sections: HashMap<&'static str, &str> = HashMap::new();
    for s in sections {
        let name = s.section.section();
        if let Some(first) = seen_sections.get(name) {
            problems.push(Problem::new(
                Some(&s.module),
                Some(name),
                format!("instance section declared twice (first by module '{first}')"),
            ));
            continue;
        }
        seen_sections.insert(name, &s.module);
        configured.insert(
            name,
            instances::validate(&s.module, &s.section, &sources, &mut problems),
        );
    }

    if problems.is_empty() {
        Ok(Config {
            environment: env_name_value,
            values,
            secrets,
            sections: configured,
            statuses,
            legacy_uses,
        })
    } else {
        Err(problems)
    }
}

fn resolve(
    d: &Declared,
    sources: &Sources,
    values: &mut HashMap<&'static str, Box<dyn Any + Send + Sync>>,
    problems: &mut Vec<Problem>,
) -> Option<SettingStatus> {
    let key = d.setting.key();
    let env_var = key.env_name();
    // The canonical variable, then the legacy variables, then the files (where a legacy key was
    // already read as the canonical key). Each says which legacy key gave the value, if any.
    let from_env = || {
        if let Some(v) = sources.env.get(&env_var) {
            return Some((
                Raw::Text(v),
                format!("environment variable {env_var}"),
                None,
            ));
        }
        d.setting.legacy_keys().iter().find_map(|lk| {
            let var = lk.env_name();
            sources.env.get(&var).map(|v| {
                (
                    Raw::Text(v),
                    format!("environment variable {var} (legacy key {lk})"),
                    Some(lk.as_str().to_owned()),
                )
            })
        })
    };
    let from_file = || {
        sources.leaves.get(key.as_str()).and_then(|leaf| {
            let value = leaf.value.clone()?;
            Some(match &leaf.legacy {
                Some(lk) => (
                    value,
                    format!("{} (legacy key {lk})", leaf.source),
                    Some(lk.clone()),
                ),
                None => (value, leaf.source.clone(), None),
            })
        })
    };
    let found = from_env().or_else(from_file);
    let from_legacy = found.as_ref().is_some_and(|(_, _, lk)| lk.is_some());
    let decorate = |mut st: SettingStatus| {
        st.legacy_keys = d
            .setting
            .legacy_keys()
            .iter()
            .map(|k| k.as_str().to_owned())
            .collect();
        st.from_legacy_key = from_legacy;
        st
    };
    match d.setting.resolve(found.as_ref().map(|(raw, _, _)| raw)) {
        Resolved::Value {
            boxed,
            display,
            from_default,
        } => {
            values.insert(key.as_str(), boxed);
            let origin = if from_default {
                "default".to_owned()
            } else {
                found.map_or_else(|| "default".to_owned(), |(_, src, _)| src)
            };
            Some(decorate(status::build_status(
                &d.module,
                key.as_str(),
                d.setting.describe(),
                d.setting.is_secret(),
                d.setting.is_required(),
                d.setting.description(),
                Some(origin),
                Some(display),
            )))
        }
        Resolved::Malformed => {
            if let Some((raw, source, _)) = found {
                let found_text = if d.setting.is_secret() {
                    String::new()
                } else {
                    format!(", found '{raw}'")
                };
                problems.push(
                    Problem::new(
                        Some(&d.module),
                        Some(key.as_str()),
                        format!("expected {}{found_text}", d.setting.describe()),
                    )
                    .with_source(source),
                );
            }
            None
        }
        Resolved::Missing { required: true } => {
            let secret_hint = if d.setting.is_secret() {
                ", config/secrets.local.yaml (local and test only)"
            } else {
                ""
            };
            problems.push(Problem::new(
                Some(&d.module),
                Some(key.as_str()),
                format!(
                    "missing required setting; set it in config/application.yaml{secret_hint} or as environment variable {env_var}"
                ),
            ));
            None
        }
        Resolved::Missing { required: false } => Some(decorate(status::build_status(
            &d.module,
            key.as_str(),
            d.setting.describe(),
            d.setting.is_secret(),
            d.setting.is_required(),
            d.setting.description(),
            None,
            None,
        ))),
    }
}

/// Fails when two different keys would read the same environment variable (core contract section
/// 4): every declared key against every other, and the instance keys found in the files (those
/// with an `instances` segment) against the declared keys and each other.
fn check_environment_names(
    declarations: &[Declared],
    leaves: &Leaves,
    problems: &mut Vec<Problem>,
) {
    let mut claimed: HashMap<String, (String, String)> = HashMap::new();
    let mut claim = |env: String,
                     key: &str,
                     label: String,
                     module: Option<&str>,
                     problems: &mut Vec<Problem>| {
        match claimed.get(&env) {
            Some((first_key, first_label)) if first_key != key => {
                problems.push(Problem::new(
                    module,
                    Some(key),
                    format!(
                        "reads environment variable {env}, which key '{first_key}' ({first_label}) reads too; keys may \
                         contain '_' and both '.' and '-' become '_', so rename one of them"
                    ),
                ));
            }
            Some(_) => {}
            None => {
                claimed.insert(env, (key.to_owned(), label));
            }
        }
    };
    for d in declarations {
        let key = d.setting.key();
        claim(
            key.env_name(),
            key.as_str(),
            format!("declared by module '{}'", d.module),
            Some(&d.module),
            problems,
        );
        for lk in d.setting.legacy_keys() {
            claim(
                lk.env_name(),
                lk.as_str(),
                format!("a legacy key of '{key}', declared by module '{}'", d.module),
                Some(&d.module),
                problems,
            );
        }
    }
    for (key, leaf) in leaves {
        if !(key.starts_with("instances.") || key.contains(".instances.")) {
            continue;
        }
        claim(
            env_name(key),
            key,
            format!("an instance setting in {}", leaf.source),
            None,
            problems,
        );
    }
}
