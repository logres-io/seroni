//! The loader: sources in order, names in files, application defaults, YAML files that fail
//! start-up (env-files contract sections 2, 5, 6 and 8).

use std::any::Any;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use super::dotenv::{DotenvEntry, parse_dotenv};
use super::key::{Key, env_name};
use super::keyrules::{
    GUIDE_HINT, KeyRules, RemovedKey, expand_pattern, is_component_segment, moved_to,
};
use super::setting::Resolved;
use super::status::{self, SettingStatus};
use super::{Config, Declared, Environment, LegacyKeyUse};
use crate::problem::Problem;

/// The names of the files read from the configuration directory (env-files contract section 3).
const FILE_ENV: &str = ".env";
const FILE_ENV_LOCAL: &str = ".env.local";

/// The source text of the application's defaults.
const SOURCE_DEFAULTS: &str = "application defaults";

/// The environment variable a name in a file stands for: the declared key, and the legacy key when
/// the name is the environment variable of one.
#[derive(Clone, Copy)]
struct EnvOwner {
    key: &'static str,
    legacy: Option<&'static str>,
}

/// A prefix of environment variable names (the environment form of a component, without its `_`)
/// and the module it belongs to.
struct Component {
    prefix: String,
    module: String,
}

/// A value text from a file or the application's defaults.
struct Given {
    text: String,
    source: String,
    legacy: Option<&'static str>,
}

/// What a lookup of a key found.
struct Found {
    text: String,
    source: String,
    legacy: Option<&'static str>,
}

struct Loader<'a> {
    environment: &'a Environment,
    rules: &'a KeyRules,
    problems: Vec<Problem>,
    warnings: Vec<String>,
    declared_by: BTreeMap<String, String>,
    /// Canonical key to its legacy keys; a legacy key to its canonical key and module.
    legacy_of: HashMap<&'static str, Vec<Key>>,
    legacy_owner: BTreeMap<String, (&'static str, String)>,
    /// The environment variable of a declared key, or of one of its legacy keys, to the key it gives
    /// (env-files contract section 5, rule 1).
    env_keys: BTreeMap<String, EnvOwner>,
    secrets: HashSet<String>,
    components: Vec<Component>,
    /// The values the application's defaults and the files gave, the highest source read last
    /// winning, by canonical key.
    given: HashMap<String, Given>,
    /// The legacy keys given by a source, by canonical key, lowest precedence first.
    used: HashMap<String, Vec<(String, String)>>,
}

/// Loads and validates configuration. Every problem is returned.
pub(crate) fn load(
    directory: &Path,
    environment: &Environment,
    declarations: &[Declared],
    defaults: &BTreeMap<String, String>,
    rules: &KeyRules,
) -> Result<Config, Vec<Problem>> {
    let app_env = environment
        .get("APP_ENV")
        .filter(|e| !e.trim().is_empty())
        .unwrap_or_else(|| "local".to_owned());

    let mut l = Loader {
        environment,
        rules,
        problems: Vec::new(),
        warnings: Vec::new(),
        declared_by: BTreeMap::new(),
        legacy_of: HashMap::new(),
        legacy_owner: BTreeMap::new(),
        env_keys: BTreeMap::new(),
        secrets: HashSet::new(),
        components: Vec::new(),
        given: HashMap::new(),
        used: HashMap::new(),
    };
    l.check_yaml_files(directory);
    let accepted = l.declare(declarations);
    l.prepare_rules();
    l.apply_defaults(defaults);
    for name in [FILE_ENV, FILE_ENV_LOCAL] {
        l.read_file(directory, name, name == FILE_ENV, &app_env);
    }

    l.check_both_spellings_in_environment(&accepted);
    let mut values: HashMap<&'static str, Box<dyn Any + Send + Sync>> = HashMap::new();
    let mut secrets = Vec::new();
    let mut statuses = Vec::new();
    for d in &accepted {
        if d.setting.is_secret() {
            secrets.push(d.setting.key().as_str());
        }
        if let Some(st) = l.resolve(d, &mut values) {
            statuses.push(st);
        }
    }
    let legacy_uses: Vec<LegacyKeyUse> = accepted
        .iter()
        .filter_map(|d| {
            let key = d.setting.key().as_str();
            let (legacy_key, source) = l.used.get(key)?.last()?;
            Some(LegacyKeyUse {
                module: d.module.clone(),
                key: key.to_owned(),
                legacy_key: legacy_key.clone(),
                source: source.clone(),
            })
        })
        .collect();

    l.check_environment_names(declarations);
    l.check_removed_in_environment();

    if l.problems.is_empty() {
        Ok(Config {
            environment: app_env,
            values,
            secrets,
            statuses,
            legacy_uses,
            warnings: l.warnings,
        })
    } else {
        Err(l.problems)
    }
}

/// How a file is shown in a problem: its name, under the configuration directory when that is not
/// the working directory.
fn shown(directory: &Path, name: &str) -> String {
    if directory.as_os_str().is_empty() || directory == Path::new(".") {
        name.to_owned()
    } else {
        directory.join(name).display().to_string()
    }
}

fn is_yaml_config_name(name: &str) -> bool {
    name == "application.yaml"
        || name == "secrets.local.yaml"
        || (name.starts_with("application-") && name.ends_with(".yaml"))
}

fn quote_list(keys: &[String]) -> String {
    keys.iter()
        .map(|k| format!("'{k}'"))
        .collect::<Vec<_>>()
        .join(" and ")
}

impl Loader<'_> {
    /// Fails when the configuration directory, or `config/` under it, holds a file of the YAML
    /// configuration that is no longer read (env-files contract section 8).
    fn check_yaml_files(&mut self, directory: &Path) {
        let mut seen: HashSet<PathBuf> = HashSet::new();
        for dir in [directory.to_path_buf(), directory.join("config")] {
            let Ok(read) = fs::read_dir(&dir) else {
                continue;
            };
            let mut names: Vec<String> = read
                .filter_map(Result::ok)
                .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| is_yaml_config_name(n))
                .collect();
            names.sort();
            for name in names {
                let path = dir.join(&name);
                if !seen.insert(path.clone()) {
                    continue;
                }
                let shown = if dir == directory {
                    shown(directory, &name)
                } else {
                    format!("{}/{name}", shown(directory, "config"))
                };
                self.problems.push(Problem::new(
                    None,
                    None,
                    format!(
                        "{shown} is no longer read: move its values to .env, the defaults of the application, \
                         or the deployment's environment (`seroni config from-yaml` converts it)"
                    ),
                ));
            }
        }
    }

    /// Accepts the distinct declarations, in order, and reports the others.
    fn declare<'d>(&mut self, declarations: &'d [Declared]) -> Vec<&'d Declared> {
        let mut accepted: Vec<&Declared> = Vec::new();
        for d in declarations {
            let key = d.setting.key();
            if let Some(first) = self.declared_by.get(key.as_str()) {
                self.problems.push(Problem::new(
                    Some(&d.module),
                    Some(key.as_str()),
                    format!("declared twice (first by module '{first}')"),
                ));
                continue;
            }
            self.declared_by
                .insert(key.as_str().to_owned(), d.module.clone());
            accepted.push(d);
        }

        // Legacy keys: each is the spelling of one setting only, and never the key of another.
        for d in &accepted {
            let key = d.setting.key();
            for lk in d.setting.legacy_keys() {
                let lk_text = lk.as_str();
                if lk_text == key.as_str() {
                    self.problems.push(Problem::new(
                        Some(&d.module),
                        Some(key.as_str()),
                        "declares itself as its legacy key",
                    ));
                } else if let Some(module) = self.declared_by.get(lk_text) {
                    self.problems.push(Problem::new(
                        Some(&d.module),
                        Some(key.as_str()),
                        format!(
                            "legacy key '{lk_text}' is the key of a setting declared by module '{module}'"
                        ),
                    ));
                } else if let Some((owner, module)) = self.legacy_owner.get(lk_text) {
                    self.problems.push(Problem::new(
                        Some(&d.module),
                        Some(key.as_str()),
                        format!(
                            "legacy key '{lk_text}' is already a legacy key of '{owner}' (module '{module}')"
                        ),
                    ));
                } else {
                    self.legacy_owner
                        .insert(lk_text.to_owned(), (key.as_str(), d.module.clone()));
                    self.legacy_of.entry(key.as_str()).or_default().push(*lk);
                }
            }
        }

        for d in &accepted {
            let key = d.setting.key();
            if d.setting.is_secret() {
                self.secrets.insert(key.as_str().to_owned());
            }
            self.env_keys.entry(key.env_name()).or_insert(EnvOwner {
                key: key.as_str(),
                legacy: None,
            });
            for lk in self
                .legacy_of
                .get(key.as_str())
                .cloned()
                .unwrap_or_default()
            {
                self.env_keys.entry(lk.env_name()).or_insert(EnvOwner {
                    key: key.as_str(),
                    legacy: Some(lk.as_str()),
                });
            }
        }
        accepted
    }

    /// Checks the key rules, and lists the components a name in a file may be under: the first
    /// segment of every declared key, every claimed component and every claimed legacy component.
    fn prepare_rules(&mut self) {
        let rules = self.rules;
        for r in &rules.removed {
            if !r.valid() {
                self.problems.push(Problem::new(
                    Some(&r.module),
                    Some(&r.pattern),
                    "invalid removed-key pattern",
                ));
            }
        }
        let mut prefixes: BTreeMap<String, String> = BTreeMap::new();
        for (key, module) in &self.declared_by {
            let first = key.split('.').next().unwrap_or(key);
            let prefix = env_name(first);
            match prefixes.get(&prefix) {
                Some(m) if m <= module => {}
                _ => {
                    prefixes.insert(prefix, module.clone());
                }
            }
        }
        let mut claimed_by: BTreeMap<&str, &str> = BTreeMap::new();
        for c in &rules.claims {
            if !is_component_segment(&c.component) {
                self.problems.push(Problem::new(
                    Some(&c.module),
                    Some(&c.component),
                    "a claimed component must match [a-z][a-z0-9_-]*",
                ));
                continue;
            }
            if let Some(earlier) = claimed_by.get(c.component.as_str()) {
                self.problems.push(Problem::new(
                    Some(&c.module),
                    Some(&c.component),
                    format!(
                        "component '{}' is already claimed by module '{earlier}'",
                        c.component
                    ),
                ));
                continue;
            }
            claimed_by.insert(&c.component, &c.module);
            prefixes.insert(env_name(&c.component), c.module.clone());
        }
        let mut legacy_claimed_by: BTreeMap<&str, &str> = BTreeMap::new();
        for c in &rules.legacy_claims {
            if !is_component_segment(&c.component) {
                self.problems.push(Problem::new(
                    Some(&c.module),
                    Some(&c.component),
                    "a claimed legacy component must match [a-z][a-z0-9_-]*",
                ));
                continue;
            }
            if let Some(earlier) = claimed_by.get(c.component.as_str()) {
                self.problems.push(Problem::new(
                    Some(&c.module),
                    Some(&c.component),
                    format!(
                        "legacy component '{}' is a component claimed by module '{earlier}'",
                        c.component
                    ),
                ));
                continue;
            }
            if let Some(earlier) = legacy_claimed_by.get(c.component.as_str()) {
                self.problems.push(Problem::new(
                    Some(&c.module),
                    Some(&c.component),
                    format!(
                        "legacy component '{}' is already claimed by module '{earlier}'",
                        c.component
                    ),
                ));
                continue;
            }
            legacy_claimed_by.insert(&c.component, &c.module);
            prefixes.insert(env_name(&c.component), c.module.clone());
        }
        self.components = prefixes
            .into_iter()
            .map(|(prefix, module)| Component { prefix, module })
            .collect();
    }

    /// Takes the application's defaults (env-files contract section 6), the lowest source an
    /// application controls: a default for a key no module declares, or for a secret, is a problem.
    fn apply_defaults(&mut self, defaults: &BTreeMap<String, String>) {
        for (key, text) in defaults {
            let Some(module) = self.declared_by.get(key).cloned() else {
                if let Some(r) = self.removed_match(key) {
                    self.problems.push(moved_to(&r, key, SOURCE_DEFAULTS));
                } else {
                    self.problems.push(
                        Problem::new(None, Some(key), "unknown key: no module declares it")
                            .with_source(SOURCE_DEFAULTS),
                    );
                }
                continue;
            };
            if self.secrets.contains(key) {
                self.problems.push(
                    Problem::new(
                        Some(&module),
                        Some(key),
                        format!("secret setting '{key}' cannot have a default"),
                    )
                    .with_source(SOURCE_DEFAULTS),
                );
                continue;
            }
            self.given.insert(
                key.clone(),
                Given {
                    text: text.clone(),
                    source: SOURCE_DEFAULTS.to_owned(),
                    legacy: None,
                },
            );
        }
    }

    fn removed_match(&self, key: &str) -> Option<RemovedKey> {
        self.rules
            .removed
            .iter()
            .find(|r| r.valid() && r.matches(key))
            .cloned()
    }

    /// Reads one of the files, when it is there. Outside local and test it is ignored, with a
    /// warning that names it (env-files contract section 2). `committed` says the file is `.env`,
    /// which holds no secret (section 5, rule 4).
    fn read_file(&mut self, directory: &Path, name: &str, committed: bool, app_env: &str) {
        let file = directory.join(name);
        if !file.is_file() {
            return;
        }
        let path = shown(directory, name);
        if app_env != "local" && app_env != "test" {
            self.warnings.push(format!(
                "{path} is ignored: APP_ENV is '{app_env}', and the configuration files are read only when it is local or test"
            ));
            return;
        }
        let bytes = match fs::read(&file) {
            Ok(b) => b,
            Err(e) => {
                self.problems.push(
                    Problem::new(None, None, format!("cannot read file: {e}")).with_source(path),
                );
                return;
            }
        };
        let Ok(text) = String::from_utf8(bytes) else {
            self.problems
                .push(Problem::new(None, None, "is not valid UTF-8 text").with_source(path));
            return;
        };
        let (entries, failures) = parse_dotenv(&text);
        for f in &failures {
            self.problems
                .push(Problem::new(None, None, f.to_string()).with_source(path.clone()));
        }
        self.read_names(&path, committed, &entries);
    }

    /// Reads the entries of one file (env-files contract section 5): a name that is the environment
    /// variable of a declared setting, or of one of its legacy keys, gives its value; the others
    /// fail or are ignored with one warning.
    fn read_names(&mut self, path: &str, committed: bool, entries: &[DotenvEntry]) {
        struct Value {
            key: &'static str,
            legacy: Option<&'static str>,
            text: String,
        }
        let mut values: Vec<Value> = Vec::new();
        let mut order: Vec<&'static str> = Vec::new();
        let mut spellings: HashMap<&'static str, Vec<String>> = HashMap::new();
        let mut ignored: Vec<&str> = Vec::new();
        for e in entries {
            let at = format!("line {}: {}: ", e.line, e.name);
            if e.name == "APP_ENV" {
                self.problems.push(
                    Problem::new(
                        None,
                        None,
                        format!(
                            "{at}APP_ENV decides whether this file is read, so it is read from the environment only"
                        ),
                    )
                    .with_source(path),
                );
                continue;
            }
            let Some(&owner) = self.env_keys.get(&e.name) else {
                if !self.reject_name(path, e) {
                    ignored.push(&e.name);
                }
                continue;
            };
            if committed && self.secrets.contains(owner.key) && !e.value.is_empty() {
                self.problems.push(
                    Problem::new(
                        self.declared_by.get(owner.key).map(String::as_str),
                        Some(owner.key),
                        format!(
                            "{at}a secret is not given in this file, which is committed; put it in {FILE_ENV_LOCAL} or the environment"
                        ),
                    )
                    .with_source(path),
                );
                continue;
            }
            let spelling = owner.legacy.unwrap_or(owner.key);
            let list = spellings.entry(owner.key).or_default();
            if list.is_empty() {
                order.push(owner.key);
            }
            list.push(spelling.to_owned());
            values.push(Value {
                key: owner.key,
                legacy: owner.legacy,
                text: e.value.clone(),
            });
        }
        let mut clash: HashSet<&'static str> = HashSet::new();
        for key in order {
            let list = &spellings[key];
            if list.len() > 1 {
                clash.insert(key);
                self.problems.push(
                    Problem::new(
                        self.declared_by.get(key).map(String::as_str),
                        Some(key),
                        format!(
                            "given under more than one spelling: {}; give it once, as '{key}'",
                            quote_list(list)
                        ),
                    )
                    .with_source(path),
                );
            }
        }
        for v in values {
            if let Some(legacy) = v.legacy {
                if clash.contains(v.key) {
                    continue; // already reported
                }
                self.used
                    .entry(v.key.to_owned())
                    .or_default()
                    .push((legacy.to_owned(), path.to_owned()));
            }
            self.given.insert(
                v.key.to_owned(),
                Given {
                    text: v.text,
                    source: path.to_owned(),
                    legacy: v.legacy,
                },
            );
        }
        if !ignored.is_empty() {
            self.warnings.push(format!(
                "{path}: these names are not settings and are not passed to the environment, so they are ignored: {}",
                ignored.join(", ")
            ));
        }
    }

    /// Reports a name that is no declared setting when it is a removed key's or lies under a
    /// component, and says whether it did.
    fn reject_name(&mut self, path: &str, e: &DotenvEntry) -> bool {
        let at = format!("line {}: {}: ", e.line, e.name);
        if let Some(r) = self
            .rules
            .removed
            .iter()
            .find(|r| r.valid() && removed_env_matches(r, &e.name))
        {
            self.problems.push(
                Problem::new(
                    Some(&r.module),
                    None,
                    format!("{at}moved to code: {}{GUIDE_HINT}", r.moved_to),
                )
                .with_source(path),
            );
            return true;
        }
        let under: Vec<&Component> = self
            .components
            .iter()
            .filter(|c| {
                e.name
                    .strip_prefix(&c.prefix)
                    .is_some_and(|rest| rest.starts_with('_'))
            })
            .collect();
        let Some(first) = under.first() else {
            return false;
        };
        let mut pool: Vec<&str> = self
            .env_keys
            .keys()
            .filter(|name| {
                under.iter().any(|c| {
                    name.strip_prefix(&c.prefix)
                        .is_some_and(|rest| rest.starts_with('_'))
                })
            })
            .map(String::as_str)
            .collect();
        let closest = closest_names(&e.name, &mut pool);
        let message = if closest.is_empty() {
            format!(
                "{at}not a setting; no setting is declared under {}_",
                first.prefix
            )
        } else {
            format!(
                "{at}unknown setting; the closest declared names are {}",
                closest.join(", ")
            )
        };
        self.problems
            .push(Problem::new(Some(&first.module), None, message).with_source(path));
        true
    }

    /// Reports a setting whose canonical and legacy environment variables are both set
    /// (config-and-code contract section 8a, item 6).
    fn check_both_spellings_in_environment(&mut self, accepted: &[&Declared]) {
        for d in accepted {
            let key = d.setting.key();
            let Some(legacy) = self.legacy_of.get(key.as_str()).cloned() else {
                continue;
            };
            let mut set: Vec<(&'static str, String)> = Vec::new();
            if self.environment.get(&key.env_name()).is_some() {
                set.push((key.as_str(), key.env_name()));
            }
            for lk in legacy {
                let var = lk.env_name();
                if self.environment.get(&var).is_some() {
                    self.used.entry(key.as_str().to_owned()).or_default().push((
                        lk.as_str().to_owned(),
                        format!("environment variable {var}"),
                    ));
                    set.push((lk.as_str(), var));
                }
            }
            if set.len() > 1 {
                let vars: Vec<&str> = set.iter().map(|(_, v)| v.as_str()).collect();
                let keys: Vec<String> = set.iter().map(|(k, _)| (*k).to_owned()).collect();
                self.problems.push(
                    Problem::new(
                        Some(&d.module),
                        Some(key.as_str()),
                        format!(
                            "given under more than one spelling: environment variables {} (keys {}); set only '{key}'",
                            vars.join(" and "),
                            quote_list(&keys)
                        ),
                    )
                    .with_source("environment"),
                );
            }
        }
    }

    /// The raw text of a key: the environment variable derived from the key, else the environment
    /// variable of one of its legacy keys, else the value a file or the application's defaults gave.
    fn find(&self, key: Key) -> Option<Found> {
        let var = key.env_name();
        if let Some(text) = self.environment.get(&var) {
            return Some(Found {
                text,
                source: format!("environment variable {var}"),
                legacy: None,
            });
        }
        for lk in self.legacy_of.get(key.as_str()).into_iter().flatten() {
            let var = lk.env_name();
            if let Some(text) = self.environment.get(&var) {
                return Some(Found {
                    text,
                    source: format!("environment variable {var} (legacy key {lk})"),
                    legacy: Some(lk.as_str()),
                });
            }
        }
        let g = self.given.get(key.as_str())?;
        Some(Found {
            text: g.text.clone(),
            source: match g.legacy {
                Some(lk) => format!("{} (legacy key {lk})", g.source),
                None => g.source.clone(),
            },
            legacy: g.legacy,
        })
    }

    fn resolve(
        &mut self,
        d: &Declared,
        values: &mut HashMap<&'static str, Box<dyn Any + Send + Sync>>,
    ) -> Option<SettingStatus> {
        let key = d.setting.key();
        let env_var = key.env_name();
        let found = self.find(key);
        let from_legacy = found.as_ref().is_some_and(|f| f.legacy.is_some());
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
        match d.setting.resolve(found.as_ref().map(|f| f.text.as_str())) {
            Resolved::Value {
                boxed,
                display,
                from_default,
            } => {
                values.insert(key.as_str(), boxed);
                let origin = if from_default {
                    "default".to_owned()
                } else {
                    found.map_or_else(|| "default".to_owned(), |f| f.source)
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
                if let Some(f) = found {
                    let found_text = if d.setting.is_secret() {
                        String::new()
                    } else {
                        format!(", found '{}'", f.text)
                    };
                    self.problems.push(
                        Problem::new(
                            Some(&d.module),
                            Some(key.as_str()),
                            format!("expected {}{found_text}", d.setting.describe()),
                        )
                        .with_source(f.source),
                    );
                }
                None
            }
            Resolved::Missing { required: true } => {
                let file = if d.setting.is_secret() {
                    FILE_ENV_LOCAL
                } else {
                    FILE_ENV
                };
                self.problems.push(Problem::new(
                    Some(&d.module),
                    Some(key.as_str()),
                    format!(
                        "missing required setting; set it in {file} (local and test only) or as environment variable {env_var}"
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

    /// Fails when two different declared keys would read the same environment variable (core
    /// contract section 4).
    fn check_environment_names(&mut self, declarations: &[Declared]) {
        let mut claimed: HashMap<String, (String, String)> = HashMap::new();
        let mut claim = |env: String,
                         key: &str,
                         label: String,
                         module: &str,
                         problems: &mut Vec<Problem>| {
            match claimed.get(&env) {
                Some((first_key, first_label)) if first_key != key => {
                    problems.push(Problem::new(
                        Some(module),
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
                &d.module,
                &mut self.problems,
            );
            for lk in d.setting.legacy_keys() {
                claim(
                    lk.env_name(),
                    lk.as_str(),
                    format!("a legacy key of '{key}', declared by module '{}'", d.module),
                    &d.module,
                    &mut self.problems,
                );
            }
        }
    }

    /// Fails for the environment variables derived from removed patterns of two or more segments,
    /// each `*` replaced by the names found at that position in the declared keys (the instances
    /// named in code). The environment is never scanned.
    fn check_removed_in_environment(&mut self) {
        let keys: Vec<&str> = self.declared_by.keys().map(String::as_str).collect();
        let mut found = Vec::new();
        for r in &self.rules.removed {
            if !r.valid() {
                continue;
            }
            let segments: Vec<&str> = r.pattern.split('.').collect();
            if segments.len() < 2 {
                continue;
            }
            for key in expand_pattern(&segments, &keys) {
                if self.declared_by.contains_key(&key) {
                    continue;
                }
                let var = env_name(&key);
                if self.environment.get(&var).is_some() {
                    found.push(moved_to(r, &key, &format!("environment variable {var}")));
                }
            }
        }
        self.problems.extend(found);
    }
}

/// Whether the environment variable name of a file matches a removed key: its segments in the
/// environment form, `*` for any text, then nothing or `_` and more.
fn removed_env_matches(r: &RemovedKey, name: &str) -> bool {
    enum Part {
        Literal(String),
        Any,
    }
    let parts: Vec<Part> = r
        .pattern
        .split('.')
        .map(|seg| {
            if seg == "*" {
                Part::Any
            } else {
                Part::Literal(env_name(seg))
            }
        })
        .collect();

    fn matches(name: &str, parts: &[Part], first: bool) -> bool {
        let Some((part, rest)) = parts.split_first() else {
            return name.is_empty() || name.starts_with('_');
        };
        let name = if first {
            name
        } else {
            match name.strip_prefix('_') {
                Some(n) => n,
                None => return false,
            }
        };
        match part {
            Part::Literal(l) => name
                .strip_prefix(l.as_str())
                .is_some_and(|n| matches(n, rest, false)),
            Part::Any => (1..=name.len())
                .filter(|&i| name.is_char_boundary(i))
                .any(|i| matches(&name[i..], rest, false)),
        }
    }
    matches(name, &parts, true)
}

/// Up to three of the names nearest to `name`, nearest first.
fn closest_names<'a>(name: &str, pool: &mut [&'a str]) -> Vec<&'a str> {
    pool.sort_unstable();
    pool.sort_by_key(|candidate| edit_distance(name, candidate));
    pool.iter().take(3).copied().collect()
}

/// The Levenshtein distance of two names.
fn edit_distance(a: &str, b: &str) -> usize {
    let a = a.as_bytes();
    let b = b.as_bytes();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    for i in 1..=a.len() {
        let mut cur = vec![0; b.len() + 1];
        cur[0] = i;
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            cur[j] = (prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + cost);
        }
        prev = cur;
    }
    prev[b.len()]
}
