//! The findings (contract sections 3 and 4).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use super::config::{CONFIG_FILE, Config, Owner};
use super::source::Source;
use super::sql;

/// One breach of `modules.yaml`.
#[derive(Debug)]
pub(super) struct Finding {
    /// Identifies the finding in the baseline; it holds no line number.
    pub(super) key: String,
    /// Where it is and what to do about it.
    pub(super) detail: String,
    /// False for a mistake in the declaration, or a unit or query file it does not place: fixed at
    /// once, never in the baseline.
    pub(super) lasting: bool,
}

fn lasting(key: String, detail: String) -> Finding {
    Finding {
        key,
        detail,
        lasting: true,
    }
}

fn mistake(key: String, detail: String) -> Finding {
    Finding {
        key,
        detail,
        lasting: false,
    }
}

/// Table to the module that owns it.
type Tables = BTreeMap<String, String>;

/// The findings, sorted by key, each key once.
pub(super) fn check(dir: &Path, config: &Config, source: &Source) -> Result<Vec<Finding>, String> {
    paths_exist(dir, config)?;
    let (tables, unowned) = tables(dir, config)?;
    let mut out = imports(config, source);
    out.extend(unowned.into_iter().map(|table| {
        mistake(
            format!("unowned {table}"),
            format!(
                "table {table}: its migration is in no module; name it in a module's tables in {CONFIG_FILE}"
            ),
        )
    }));
    out.extend(cycles(config));
    out.extend(statements(dir, config, source, &tables)?);
    out.sort_by(|a, b| a.key.cmp(&b.key));
    out.dedup_by(|a, b| a.key == b.key);
    Ok(out)
}

/// A path names a directory or file, or a module's file without its extension.
fn paths_exist(dir: &Path, config: &Config) -> Result<(), String> {
    let modules = config
        .modules
        .values()
        .flat_map(|m| m.paths.iter().chain(&m.queries));
    for path in config
        .roots
        .iter()
        .chain(&config.shared)
        .chain(&config.queries)
        .chain(modules)
    {
        if !dir.join(path).exists() && !dir.join(format!("{path}.rs")).is_file() {
            return Err(format!("{CONFIG_FILE}: {path:?} is not there"));
        }
    }
    Ok(())
}

/// The owner of each table (the module that names it, else the one whose migrations created it), and
/// the tables that migrations outside every module create and no module names.
fn tables(dir: &Path, config: &Config) -> Result<(Tables, Vec<String>), String> {
    let mut tables = Tables::new();
    for (name, module) in &config.modules {
        for table in &module.tables {
            if let Some(previous) = tables.insert(table.clone(), name.clone()) {
                return Err(format!(
                    "{CONFIG_FILE}: table {table} is claimed by both {previous} and {name}"
                ));
            }
        }
    }
    let claimed: BTreeSet<String> = tables.keys().cloned().collect();
    // By the module whose paths cover the migration, the longest first; "" for none.
    let mut created: BTreeMap<&str, Tables> = BTreeMap::new();
    for file in sql_under(dir, &[".".to_owned()])? {
        if !is_migration(&file) {
            continue;
        }
        let module = match config.owner_of(parent_of(&file)) {
            Owner::Module(name) => name,
            Owner::Unowned | Owner::Root | Owner::Shared => "",
        };
        sql::created_tables(
            &read(dir, &file)?,
            module,
            created.entry(module).or_default(),
        );
    }
    let outside = created.remove("").unwrap_or_default();
    for (name, owned) in created {
        for table in owned.into_keys() {
            if claimed.contains(&table) {
                continue;
            }
            if let Some(previous) = tables.insert(table.clone(), name.to_owned()) {
                return Err(format!(
                    "table {table} belongs to both {previous} and {name}: its migrations are in one module only"
                ));
            }
        }
    }
    let unowned = outside
        .into_keys()
        .filter(|table| !tables.contains_key(table))
        .collect();
    for (name, module) in &config.modules {
        for table in &module.reads {
            if tables.get(table).is_none_or(|owner| owner == name) {
                return Err(format!(
                    "{CONFIG_FILE}: module {name} reads {table:?}, which is no table of another module"
                ));
            }
        }
    }
    Ok((tables, unowned))
}

fn read(dir: &Path, file: &str) -> Result<String, String> {
    fs::read_to_string(dir.join(file)).map_err(|e| format!("cannot read {file}: {e}"))
}

/// The directory of a file, `.` for one directly in the application's.
fn parent_of(file: &str) -> &str {
    file.rsplit_once('/').map_or(".", |(parent, _)| parent)
}

/// A `.sql` file in a directory named `migrations`, or below one.
fn is_migration(file: &str) -> bool {
    file.rsplit('/').skip(1).any(|part| part == "migrations")
}

/// The `.sql` files at or below `paths`, sorted, leaving out tests and their data, build output,
/// dependencies, hidden directories and nested crates.
fn sql_under(dir: &Path, paths: &[String]) -> Result<BTreeSet<String>, String> {
    let mut out = BTreeSet::new();
    for path in paths {
        if dir.join(path).is_dir() {
            walk(dir, path, &mut out)?;
        } else if Path::new(path).extension().is_some_and(|e| e == "sql") {
            out.insert(path.clone());
        }
    }
    Ok(out)
}

fn walk(dir: &Path, relative: &str, out: &mut BTreeSet<String>) -> Result<(), String> {
    let failed = |e| format!("cannot list {relative}: {e}");
    for entry in fs::read_dir(dir.join(relative)).map_err(failed)? {
        let entry = entry.map_err(failed)?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = if relative == "." {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        if entry.file_type().map_err(failed)?.is_dir() {
            let skipped = matches!(
                name.as_str(),
                "testdata" | "tests" | "target" | "vendor" | "node_modules"
            ) || name.starts_with('.')
                || dir.join(&path).join("Cargo.toml").is_file();
            if !skipped {
                walk(dir, &path, out)?;
            }
        } else if Path::new(&name).extension().is_some_and(|e| e == "sql") {
            out.insert(path);
        }
    }
    Ok(())
}

fn imports(config: &Config, source: &Source) -> Vec<Finding> {
    let mut out = Vec::new();
    let mut used: BTreeSet<(&str, &str)> = BTreeSet::new();
    for (from, imports) in &source.units {
        let from_owner = config.owner_of(from);
        match from_owner {
            Owner::Unowned => out.push(mistake(
                format!("unplaced {from}"),
                format!(
                    "{from}: the unit belongs to no module; add it to a module's paths, to shared or to roots in {CONFIG_FILE}"
                ),
            )),
            Owner::Root => continue,
            Owner::Shared | Owner::Module(_) => {}
        }
        for to in imports {
            let key = format!("import {from} -> {to}");
            match (from_owner, config.owner_of(to)) {
                (Owner::Unowned | Owner::Root, _) | (_, Owner::Unowned | Owner::Shared) => {}
                (_, Owner::Root) => out.push(lasting(
                    key,
                    format!(
                        "{from} imports {to}, which puts the application together; only a root may import it"
                    ),
                )),
                (Owner::Shared, Owner::Module(module)) => out.push(lasting(
                    key,
                    format!("{from} is shared, so it may not import module {module} ({to})"),
                )),
                (Owner::Module(a), Owner::Module(b)) => {
                    if a != b {
                        used.insert((a, b));
                        if !config.modules[a].uses.iter().any(|u| u == b) {
                            out.push(lasting(
                                key,
                                format!("{from} imports {to}, but module {a} does not use module {b}"),
                            ));
                        }
                    }
                }
            }
        }
    }
    for (name, module) in &config.modules {
        for target in &module.uses {
            if !used.contains(&(name.as_str(), target.as_str())) {
                out.push(mistake(
                    format!("unneeded-use {name} -> {target}"),
                    format!(
                        "module {name} no longer imports module {target}; remove it from uses in {CONFIG_FILE}"
                    ),
                ));
            }
        }
    }
    out
}

/// Each declared use that is part of a circle of modules.
fn cycles(config: &Config) -> Vec<Finding> {
    let reaches = |from: &str, to: &str| {
        let mut seen = BTreeSet::from([from]);
        let mut queue = vec![from];
        while let Some(next) = queue.pop() {
            if next == to {
                return true;
            }
            for used in &config.modules[next].uses {
                if seen.insert(used) {
                    queue.push(used);
                }
            }
        }
        false
    };
    let mut out = Vec::new();
    for (name, module) in &config.modules {
        for target in &module.uses {
            if reaches(target, name) {
                out.push(lasting(
                    format!("cycle {name} -> {target}"),
                    format!("module {name} uses module {target}, which leads back to {name}"),
                ));
            }
        }
    }
    out
}

/// Reads statements against the owners of the tables.
struct Uses<'a> {
    config: &'a Config,
    tables: &'a Tables,
    read: BTreeSet<(String, String)>,
    findings: Vec<Finding>,
}

impl Uses<'_> {
    fn report(&mut self, module: &str, file: &str, statement: &str, first_line: usize) {
        for used in sql::table_uses(statement, self.tables) {
            let table = &used.table;
            let owner = &self.tables[table];
            if owner == module {
                continue;
            }
            let place = format!("{file}:{}", first_line + used.line - 1);
            if used.write {
                self.findings.push(lasting(
                    format!("write {file} -> {table}"),
                    format!(
                        "{place}: module {module} writes {table}, a table of module {owner}; call that module instead"
                    ),
                ));
                continue;
            }
            self.read.insert((module.to_owned(), table.clone()));
            if !self.config.modules[module].reads.contains(table) {
                self.findings.push(lasting(
                    format!("read {file} -> {table}"),
                    format!(
                        "{place}: module {module} reads {table}, a table of module {owner}; call that module, or name the table in reads"
                    ),
                ));
            }
        }
    }
}

fn statements(
    dir: &Path,
    config: &Config,
    source: &Source,
    tables: &Tables,
) -> Result<Vec<Finding>, String> {
    let mut uses = Uses {
        config,
        tables,
        read: BTreeSet::new(),
        findings: Vec::new(),
    };
    let mut claimed: BTreeMap<&str, &str> = BTreeMap::new();
    for (name, module) in &config.modules {
        let mut files = sql_under(dir, &module.paths)?;
        files.retain(|file| {
            !is_migration(file) && config.owner_of(parent_of(file)) == Owner::Module(name)
        });
        for file in &module.queries {
            if let Some(previous) = claimed.insert(file, name) {
                return Err(format!(
                    "{CONFIG_FILE}: {file} is claimed by both {previous} and {name}"
                ));
            }
            files.insert(file.clone());
        }
        for file in files {
            uses.report(name, &file, &read(dir, &file)?, 1);
        }
    }
    for file in sql_under(dir, &config.queries)? {
        if !claimed.contains_key(file.as_str()) {
            uses.findings.push(mistake(
                format!("unclaimed {file}"),
                format!(
                    "{file}: no module claims this file; name it in a module's queries in {CONFIG_FILE}"
                ),
            ));
        }
    }
    for statement in &source.statements {
        if let Owner::Module(module) = config.owner_of(&statement.unit) {
            uses.report(module, &statement.file, &statement.sql, statement.line);
        }
    }
    for (name, module) in &config.modules {
        for table in &module.reads {
            if !uses.read.contains(&(name.clone(), table.clone())) {
                uses.findings.push(mistake(
                    format!("unneeded-read {name} -> {table}"),
                    format!(
                        "module {name} no longer reads {table}; remove it from reads in {CONFIG_FILE}"
                    ),
                ));
            }
        }
    }
    Ok(uses.findings)
}
