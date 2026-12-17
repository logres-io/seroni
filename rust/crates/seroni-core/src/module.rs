//! Modules: declaration only (Rust design section 1.1). A module declares settings, instance
//! sections and migration sets, and returns typed handles for what it declared. Building services
//! is the application's own `build` function; there is no container.

use std::borrow::Cow;
use std::fmt;
use std::io::Write;
use std::marker::PhantomData;
use std::process::ExitCode;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::config::{
    ComponentClaim, Declared, DeclaredSection, InstanceSection, InstancesHandle, SectionSchema,
    Setting, SettingHandle, SettingSchema, SettingType, format_aligned_table,
    render_config_schema_json, render_config_schema_table, render_config_schema_yaml,
    section_schema_of, setting_schema_of, write_json_string,
};
use crate::problem::Problem;

/// A module id, `[a-z][a-z0-9-]*`, unique in the application; checked during constant evaluation.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ModuleId(&'static str);

impl ModuleId {
    /// A module id.
    ///
    /// # Panics
    ///
    /// When `text` does not match `[a-z][a-z0-9-]*`; in a `const` that is a compile error.
    #[must_use]
    pub const fn of(text: &'static str) -> Self {
        assert!(is_lower_code(text), "module id must match [a-z][a-z0-9-]*");
        Self(text)
    }

    /// The id text.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        self.0
    }
}

impl fmt::Debug for ModuleId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl fmt::Display for ModuleId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

/// `[a-z][a-z0-9-]*`, in a `const fn`.
pub(crate) const fn is_lower_code(text: &str) -> bool {
    let b = text.as_bytes();
    if b.is_empty() || !b[0].is_ascii_lowercase() {
        return false;
    }
    let mut i = 1;
    while i < b.len() {
        if !(b[i].is_ascii_lowercase() || b[i].is_ascii_digit() || b[i] == b'-') {
            return false;
        }
        i += 1;
    }
    true
}

/// A part of an application: declares what it needs and hands back typed handles.
#[diagnostic::on_unimplemented(
    message = "`{Self}` is not a framework `Module`",
    label = "implement `seroni_core::Module` with `id()` and `declare(...)`",
    note = "register modules on `AppBuilder::module(...)` during declaration so settings, migrations, and commands are checked at startup"
)]
pub trait Module {
    /// The handles this module returns: proof of what it declared, read after configuration.
    type Declared;

    /// The module's id.
    fn id(&self) -> ModuleId;

    /// Declares settings, instance sections and migration sets.
    fn declare(self, d: &mut Declarations<'_>) -> Self::Declared;
}

/// One migration file: `V<version>__<description>.sql` and its bytes.
#[derive(Debug, Clone)]
pub struct MigrationFile {
    name: Cow<'static, str>,
    bytes: Cow<'static, [u8]>,
}

impl MigrationFile {
    /// A file embedded in the binary (`include_bytes!`).
    #[must_use]
    pub const fn embedded(name: &'static str, bytes: &'static [u8]) -> Self {
        Self {
            name: Cow::Borrowed(name),
            bytes: Cow::Borrowed(bytes),
        }
    }

    /// A file read at run time (tools that apply a directory of migrations).
    #[must_use]
    pub fn owned(name: String, bytes: Vec<u8>) -> Self {
        Self {
            name: Cow::Owned(name),
            bytes: Cow::Owned(bytes),
        }
    }

    /// The file name.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// The file's bytes.
    #[must_use]
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }
}

/// A module's migrations: the module id they are recorded under in `fw_schema_history`, and the
/// files (database contract section 2).
#[derive(Debug, Clone)]
pub struct MigrationSet {
    module: ModuleId,
    files: Vec<MigrationFile>,
}

impl MigrationSet {
    /// A set recorded under `module`. The id is a shared contract with the Java framework: the
    /// lock table's set is `locks-database`, the outbox's `outbox`.
    #[must_use]
    pub fn new(module: ModuleId, files: impl IntoIterator<Item = MigrationFile>) -> Self {
        Self {
            module,
            files: files.into_iter().collect(),
        }
    }

    /// The module id the history records.
    #[must_use]
    pub fn module(&self) -> ModuleId {
        self.module
    }

    /// The files.
    #[must_use]
    pub fn files(&self) -> &[MigrationFile] {
        &self.files
    }
}

/// Metadata for one CLI command exposed to introspection commands such as `list`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandInfo {
    /// Command name (`[a-z][a-z0-9-]*`).
    pub name: String,
    /// Declaring module id (`"core"`, `"http"`, `"mcp"`, ...).
    pub module: String,
    /// Execution phase: `"default"`, `"declaration"`, or `"boot"`.
    pub phase: String,
    /// Short human-readable description, possibly empty.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
}

/// Read-only snapshot of everything modules declared during the declaration phase: registered
/// module ids, CLI commands, configuration setting schemas, instance section schemas, and claimed
/// configuration components.
///
/// Passed to [`DeclarationCommand::run_with_snapshot`] and returned by
/// [`crate::AppBuilder::declared_snapshot`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeclaredSnapshot {
    /// Registered module ids in registration order (`core` first).
    pub modules: Vec<ModuleId>,
    /// Declared commands sorted by name, including the default `serve` command.
    pub commands: Vec<CommandInfo>,
    /// Declared top-level setting schemas sorted by key.
    pub settings: Vec<SettingSchema>,
    /// Declared instance section schemas sorted by section path.
    pub sections: Vec<SectionSchema>,
    /// Claimed top-level configuration components sorted by component name.
    pub claimed_components: Vec<ComponentClaim>,
    /// Claimed legacy components (config-and-code contract section 8a) sorted by component name.
    pub claimed_legacy_components: Vec<ComponentClaim>,
}

impl DeclaredSnapshot {
    /// Formats declared commands as an aligned table (`COMMAND  PHASE  MODULE  DESCRIPTION`).
    #[must_use]
    pub fn commands_table(&self) -> String {
        let mut rows: Vec<[String; 4]> = Vec::with_capacity(self.commands.len() + 1);
        rows.push([
            "COMMAND".to_owned(),
            "PHASE".to_owned(),
            "MODULE".to_owned(),
            "DESCRIPTION".to_owned(),
        ]);
        for c in &self.commands {
            rows.push([
                c.name.clone(),
                c.phase.clone(),
                c.module.clone(),
                c.description.clone(),
            ]);
        }
        format_aligned_table(&rows)
    }

    /// Formats declared commands as a deterministic JSON array matching Go's `list --json`.
    #[must_use]
    pub fn commands_json(&self) -> String {
        let mut out = String::from("[");
        for (idx, c) in self.commands.iter().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            out.push_str("{\"name\":");
            write_json_string(&mut out, &c.name);
            out.push_str(",\"module\":");
            write_json_string(&mut out, &c.module);
            out.push_str(",\"phase\":");
            write_json_string(&mut out, &c.phase);
            if !c.description.is_empty() {
                out.push_str(",\"description\":");
                write_json_string(&mut out, &c.description);
            }
            out.push('}');
        }
        out.push(']');
        out
    }

    /// Formats declared commands as deterministic YAML.
    #[must_use]
    pub fn commands_yaml(&self) -> String {
        serde_norway::to_string(&self.commands).unwrap_or_default()
    }

    /// Formats declared settings and sections as an aligned table matching Go & Java
    /// `config-schema`.
    #[must_use]
    pub fn config_schema_table(&self) -> String {
        render_config_schema_table(&self.settings, &self.sections)
    }

    /// Formats declared settings and sections as deterministic JSON matching Go's
    /// `config-schema --json`.
    #[must_use]
    pub fn config_schema_json(&self) -> String {
        render_config_schema_json(&self.settings, &self.sections)
    }

    /// Formats declared settings and sections as deterministic YAML.
    #[must_use]
    pub fn config_schema_yaml(&self) -> String {
        render_config_schema_yaml(&self.settings, &self.sections)
    }
}

/// A command that runs in the declaration phase (no configuration, database, or network needed),
/// such as `list`, `config-schema`, `openapi`, or `mcp-tools`.
pub trait DeclarationCommand: Send + Sync {
    /// The name claimed as the first argument, `[a-z][a-z0-9-]*`.
    fn name(&self) -> &'static str;

    /// Short human-readable description shown by the built-in `list` command.
    fn description(&self) -> &'static str {
        ""
    }

    /// Runs synchronously with the remaining arguments, writing output to `out`.
    fn run(&self, args: Vec<String>, out: &mut dyn Write) -> ExitCode;

    /// Runs synchronously with access to the application's [`DeclaredSnapshot`].
    ///
    /// Defaults to forwarding to [`DeclarationCommand::run`], so commands that do not inspect
    /// declarations only need to implement `run`.
    fn run_with_snapshot(
        &self,
        _snapshot: &DeclaredSnapshot,
        args: Vec<String>,
        out: &mut dyn Write,
    ) -> ExitCode {
        self.run(args, out)
    }
}

/// Everything modules declared, in declaration order.
#[derive(Default)]
pub(crate) struct DeclState {
    pub(crate) modules: Vec<ModuleId>,
    pub(crate) settings: Vec<Declared>,
    pub(crate) sections: Vec<DeclaredSection>,
    pub(crate) migrations: Vec<MigrationSet>,
    pub(crate) claims: Vec<ComponentClaim>,
    pub(crate) legacy_claims: Vec<ComponentClaim>,
    pub(crate) declaration_commands: Vec<(ModuleId, Arc<dyn DeclarationCommand>)>,
    pub(crate) declared_boot_commands: Vec<CommandInfo>,
    pub(crate) problems: Vec<Problem>,
}

impl DeclState {
    pub(crate) fn setting_schemas(&self) -> Vec<SettingSchema> {
        let mut out: Vec<SettingSchema> = self
            .settings
            .iter()
            .map(|d| setting_schema_of(&d.module, d.setting.as_ref()))
            .collect();
        out.sort_by(|a, b| a.key.cmp(&b.key).then_with(|| a.module.cmp(&b.module)));
        out
    }

    pub(crate) fn section_schemas(&self) -> Vec<SectionSchema> {
        let mut out: Vec<SectionSchema> = self
            .sections
            .iter()
            .map(|s| section_schema_of(&s.module, &s.section))
            .collect();
        out.sort_by(|a, b| a.path.cmp(&b.path).then_with(|| a.module.cmp(&b.module)));
        out
    }

    pub(crate) fn snapshot(&self) -> DeclaredSnapshot {
        let mut commands = Vec::with_capacity(
            1 + self.declaration_commands.len() + self.declared_boot_commands.len(),
        );
        commands.push(CommandInfo {
            name: "serve".to_owned(),
            module: "core".to_owned(),
            phase: "default".to_owned(),
            description: "Start the application.".to_owned(),
        });
        for (module, cmd) in &self.declaration_commands {
            commands.push(CommandInfo {
                name: cmd.name().to_owned(),
                module: module.as_str().to_owned(),
                phase: "declaration".to_owned(),
                description: cmd.description().to_owned(),
            });
        }
        commands.extend(self.declared_boot_commands.iter().cloned());
        commands.sort_by(|a, b| a.name.cmp(&b.name));

        let mut claimed_components = self.claims.clone();
        claimed_components.sort_by(|a, b| {
            a.component
                .cmp(&b.component)
                .then_with(|| a.module.cmp(&b.module))
        });

        let mut claimed_legacy_components = self.legacy_claims.clone();
        claimed_legacy_components.sort_by(|a, b| {
            a.component
                .cmp(&b.component)
                .then_with(|| a.module.cmp(&b.module))
        });

        DeclaredSnapshot {
            modules: self.modules.clone(),
            commands,
            settings: self.setting_schemas(),
            sections: self.section_schemas(),
            claimed_components,
            claimed_legacy_components,
        }
    }

    fn find_claimed_command_module(&self, name: &str) -> Option<&str> {
        if let Some((m, _)) = self
            .declaration_commands
            .iter()
            .find(|(_, c)| c.name() == name)
        {
            return Some(m.as_str());
        }
        if let Some(info) = self.declared_boot_commands.iter().find(|c| c.name == name) {
            return Some(info.module.as_str());
        }
        None
    }
}

/// What a module declares through, during [`crate::AppBuilder::module`].
pub struct Declarations<'a> {
    module: ModuleId,
    state: &'a mut DeclState,
}

impl fmt::Debug for Declarations<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Declarations")
            .field("module", &self.module)
            .finish_non_exhaustive()
    }
}

impl<'a> Declarations<'a> {
    pub(crate) fn new(module: ModuleId, state: &'a mut DeclState) -> Self {
        Self { module, state }
    }

    /// The declaring module's id.
    #[must_use]
    pub fn module(&self) -> ModuleId {
        self.module
    }

    /// Declares a setting; the handle reads its value after configuration. A key declared twice
    /// fails start-up, naming both modules.
    pub fn setting<T: SettingType, P: 'static>(
        &mut self,
        setting: Setting<T, P>,
    ) -> SettingHandle<T, P> {
        self.state.settings.push(Declared {
            module: self.module.as_str().to_owned(),
            setting: Box::new(setting),
        });
        SettingHandle {
            key: setting.key(),
            presence: PhantomData,
        }
    }

    /// Declares a capability's instance section and its drivers.
    pub fn instances(&mut self, section: InstanceSection) -> InstancesHandle {
        let handle = InstancesHandle {
            section: section.section(),
        };
        self.state.sections.push(DeclaredSection {
            module: self.module.as_str().to_owned(),
            section,
        });
        handle
    }

    /// Contributes a migration set, applied in declaration order to the default database instance.
    pub fn migrations(&mut self, set: MigrationSet) {
        self.state.migrations.push(set);
    }

    /// Claims a top-level configuration component (config-and-code contract section 5): any
    /// undeclared key under `<component>.*` in a config file fails start-up.
    pub fn claim_component(&mut self, component: &'static str) {
        self.state.claims.push(ComponentClaim {
            module: self.module.as_str().to_owned(),
            component: component.to_owned(),
        });
    }

    /// Claims a legacy component (config-and-code contract section 8a, item 9): the top-level
    /// component of the legacy keys of this module's settings. Under it the legacy keys are the
    /// declared set, so any other key under `<component>.*` in a config file fails start-up as
    /// unknown. A legacy component is claimed at most once and may not be a claimed component.
    pub fn claim_legacy_component(&mut self, component: &'static str) {
        self.state.legacy_claims.push(ComponentClaim {
            module: self.module.as_str().to_owned(),
            component: component.to_owned(),
        });
    }

    /// Registers a declaration-phase command (e.g. `openapi`, `mcp-tools`), runnable before
    /// configuration. Claiming a duplicate or invalid name records a start-up problem.
    pub fn declaration_command(&mut self, command: impl DeclarationCommand + 'static) {
        let name = command.name();
        if !is_lower_code(name) {
            self.state.problems.push(Problem::new(
                Some(self.module.as_str()),
                Some(name),
                "command name must match [a-z][a-z0-9-]*",
            ));
            return;
        }
        if let Some(first) = self.state.find_claimed_command_module(name) {
            let first = first.to_owned();
            self.state.problems.push(Problem::new(
                Some(self.module.as_str()),
                Some(name),
                format!("command claimed twice (first by module '{first}')"),
            ));
            return;
        }
        self.state
            .declaration_commands
            .push((self.module, Arc::new(command)));
    }

    /// Declares a build/boot-phase CLI command (such as `sync`) so the built-in `list` command
    /// displays it without loading configuration or starting infrastructure. Bind its handler
    /// during build via [`crate::Boot::command`].
    pub fn command(&mut self, name: &'static str, description: &'static str) {
        if !is_lower_code(name) {
            self.state.problems.push(Problem::new(
                Some(self.module.as_str()),
                Some(name),
                "command name must match [a-z][a-z0-9-]*",
            ));
            return;
        }
        if let Some(first) = self.state.find_claimed_command_module(name) {
            let first = first.to_owned();
            self.state.problems.push(Problem::new(
                Some(self.module.as_str()),
                Some(name),
                format!("command claimed twice (first by module '{first}')"),
            ));
            return;
        }
        self.state.declared_boot_commands.push(CommandInfo {
            name: name.to_owned(),
            module: self.module.as_str().to_owned(),
            phase: "boot".to_owned(),
            description: description.to_owned(),
        });
    }
}
