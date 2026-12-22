//! `modules.yaml` (contract section 2).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use serde::Deserialize;

pub(super) const CONFIG_FILE: &str = "modules.yaml";

/// Every path is relative to the directory of the file, with `/`, and covers the units at and below
/// it; the longest path wins.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub(super) struct Config {
    pub(super) version: i64,
    pub(super) roots: Vec<String>,
    pub(super) shared: Vec<String>,
    pub(super) queries: Vec<String>,
    pub(super) modules: BTreeMap<String, Module>,
    /// The units that are `.rs` files directly in the directory: what the path `.` covers besides
    /// itself.
    #[serde(skip)]
    top_files: BTreeSet<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub(super) struct Module {
    pub(super) paths: Vec<String>,
    pub(super) uses: Vec<String>,
    pub(super) queries: Vec<String>,
    pub(super) tables: Vec<String>,
    pub(super) reads: Vec<String>,
}

/// What a unit or directory belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Owner<'a> {
    Unowned,
    Root,
    Shared,
    Module(&'a str),
}

pub(super) fn load(dir: &Path) -> Result<Config, String> {
    let text = fs::read_to_string(dir.join(CONFIG_FILE))
        .map_err(|e| format!("cannot read {CONFIG_FILE} in {}: {e}", dir.display()))?;
    // Through `Value` first: it refuses a key given twice, which a map would silently overwrite.
    let mut config: Config = serde_norway::from_str::<serde_norway::Value>(&text)
        .and_then(serde_norway::from_value)
        .map_err(|e| format!("{CONFIG_FILE}: {e}"))?;
    config.top_files = fs::read_dir(dir)
        .map_err(|e| format!("cannot list {}: {e}", dir.display()))?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|e| e == "rs") && path.is_file())
        .filter_map(|path| Some(path.file_stem()?.to_str()?.to_owned()))
        .collect();
    let errors = config.validate();
    if errors.is_empty() {
        Ok(config)
    } else {
        Err(format!("{CONFIG_FILE}: {}", errors.join("\n")))
    }
}

/// Whether `path` is relative and clean: `.`, or segments none of which is empty, `.` or `..`.
fn is_clean(path: &str) -> bool {
    path == "." || path.split('/').all(|s| !matches!(s, "" | "." | ".."))
}

impl Config {
    fn validate(&self) -> Vec<String> {
        let mut errors = Vec::new();
        if self.version != 1 {
            errors.push(format!(
                "version is {}; this command reads version 1",
                self.version
            ));
        }
        if self.modules.is_empty() {
            errors.push("no modules are declared".to_owned());
        }
        let mut entries = vec![
            ("roots".to_owned(), &self.roots),
            ("shared".to_owned(), &self.shared),
        ];
        for (name, module) in &self.modules {
            if module.paths.is_empty() {
                errors.push(format!("module {name} has no paths"));
            }
            entries.push((format!("module {name}"), &module.paths));
            for used in &module.uses {
                if used == name || !self.modules.contains_key(used) {
                    errors.push(format!(
                        "module {name} uses {used:?}, which is not another module"
                    ));
                }
            }
        }
        let mut owners: BTreeMap<&str, &str> = BTreeMap::new();
        for (owner, paths) in &entries {
            for path in *paths {
                if !is_clean(path) {
                    errors.push(format!(
                        "{owner}: path {path:?} is not a clean relative path"
                    ));
                }
                if let Some(previous) = owners.insert(path, owner) {
                    errors.push(format!(
                        "path {path:?} is given to both {previous} and {owner}"
                    ));
                }
            }
        }
        errors
    }

    /// The entry whose path covers `unit`, the longest if several do. The path `.` covers the files
    /// directly in the directory: as a prefix it would cover everything nobody declared.
    pub(super) fn owner_of(&self, unit: &str) -> Owner<'_> {
        let entries = self
            .roots
            .iter()
            .map(|p| (p, Owner::Root))
            .chain(self.shared.iter().map(|p| (p, Owner::Shared)))
            .chain(
                self.modules
                    .iter()
                    .flat_map(|(name, m)| m.paths.iter().map(move |p| (p, Owner::Module(name)))),
            );
        entries
            .filter(|(path, _)| {
                *path == unit
                    || if *path == "." {
                        self.top_files.contains(unit)
                    } else {
                        unit.strip_prefix(path.as_str())
                            .is_some_and(|rest| rest.starts_with('/'))
                    }
            })
            .max_by_key(|(path, _)| path.len())
            .map_or(Owner::Unowned, |(_, owner)| owner)
    }
}
