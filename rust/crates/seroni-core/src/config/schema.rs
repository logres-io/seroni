//! Introspectable configuration schemas for CLI tooling (`config-schema`,
//! `AppBuilder::setting_schemas`, matching Go `config.SettingSchema` and Java `config-schema`).

use std::collections::BTreeMap;
use std::fmt::Write as _;

use serde::{Deserialize, Serialize};

use super::instances::InstanceSection;
use super::key::{Key, env_name};
use super::setting::ErasedSetting;

/// Introspectable metadata for one declared configuration setting (used by `config-schema` and
/// [`crate::AppBuilder::setting_schemas`]).
///
/// Secrets and credential-named keys never expose a default (`has_default = false`,
/// `default = None`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingSchema {
    /// Declaring module id (empty for relative instance section keys).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub module: String,
    /// Dotted setting key.
    pub key: String,
    /// Environment variable name that overrides the setting.
    pub env: String,
    /// Other spellings of the key that are still read ("also read as"; config-and-code contract
    /// section 8a). Absent when there are none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub legacy_keys: Vec<String>,
    /// The environment variables of the legacy keys, in the same order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub legacy_envs: Vec<String>,
    /// Human-readable description of the accepted type.
    #[serde(rename = "type")]
    pub value_type: String,
    /// Safe display default when present and non-secret.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
    /// Whether a non-secret default is declared.
    pub has_default: bool,
    /// Whether the setting is required at start-up.
    pub required: bool,
    /// Whether the setting holds a secret.
    pub secret: bool,
    /// Human-readable description for tooling, when non-empty.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// Optional range or constraint hint (e.g. `"1..=100000"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<String>,
}

/// Introspectable metadata for one declared instance section (`config-schema`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionSchema {
    /// Declaring module id.
    pub module: String,
    /// Section path (e.g. `"database"`, `"locks"`).
    pub path: String,
    /// Capability name (e.g. `"Database"`, `"LockStore"`).
    pub capability: String,
    /// Default driver name, when the section declares one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_driver: Option<String>,
    /// Registered driver names, in declaration order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub drivers: Vec<String>,
    /// Sorted key schemas declared by this section's drivers.
    pub keys: Vec<SettingSchema>,
}

/// Full deterministic document emitted by `config-schema --json` / `--yaml`, matching Go's
/// `configSchemaOutput` shape (`settings` and optional `sections`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigSchemaOutput {
    /// Declared top-level settings, sorted by `key`.
    pub settings: Vec<SettingSchema>,
    /// Declared instance sections, sorted by `path` (omitted when empty).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sections: Vec<SectionSchema>,
}

pub(crate) fn setting_schema_of(module: &str, setting: &dyn ErasedSetting) -> SettingSchema {
    let key = setting.key();
    let secret = setting.is_secret();
    let default = if secret {
        None
    } else {
        setting.default_display()
    };
    SettingSchema {
        module: module.to_owned(),
        key: key.as_str().to_owned(),
        env: key.env_name(),
        legacy_keys: setting
            .legacy_keys()
            .iter()
            .map(|k| k.as_str().to_owned())
            .collect(),
        legacy_envs: setting.legacy_keys().iter().map(Key::env_name).collect(),
        value_type: setting.describe(),
        has_default: default.is_some(),
        default,
        required: setting.is_required(),
        secret,
        description: setting.description().to_owned(),
        range: setting.range().map(str::to_owned),
    }
}

pub(crate) fn section_schema_of(module: &str, section: &InstanceSection) -> SectionSchema {
    let mut keys_by_path: BTreeMap<&'static str, SettingSchema> = BTreeMap::new();
    let mut drivers = Vec::with_capacity(section.drivers().len());
    for driver in section.drivers() {
        drivers.push(driver.name().to_owned());
        for spec in driver.keys() {
            keys_by_path
                .entry(spec.path())
                .and_modify(|existing| {
                    existing.required = existing.required && spec.is_required();
                    existing.secret = existing.secret || spec.key_type().is_secret();
                })
                .or_insert_with(|| SettingSchema {
                    module: String::new(),
                    key: spec.path().to_owned(),
                    env: env_name(spec.path()),
                    legacy_keys: Vec::new(),
                    legacy_envs: Vec::new(),
                    value_type: spec.key_type().describe().to_owned(),
                    default: None,
                    has_default: false,
                    required: spec.is_required(),
                    secret: spec.key_type().is_secret(),
                    description: String::new(),
                    range: None,
                });
        }
    }
    SectionSchema {
        module: module.to_owned(),
        path: section.section().to_owned(),
        capability: section.capability().to_owned(),
        default_driver: section.default_driver_name().map(str::to_owned),
        drivers,
        keys: keys_by_path.into_values().collect(),
    }
}

/// Renders a JSON string literal with RFC 8259 escaping.
pub(crate) fn write_json_string(out: &mut String, value: &str) {
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                write!(out, "\\u{:04x}", c as u32).ok();
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn write_json_array(out: &mut String, items: &[String]) {
    out.push('[');
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        write_json_string(out, item);
    }
    out.push(']');
}

fn write_setting_schema_json(out: &mut String, schema: &SettingSchema) {
    out.push('{');
    let mut first = true;
    let mut push_key = |out: &mut String, key: &str| {
        if !first {
            out.push(',');
        }
        first = false;
        write_json_string(out, key);
        out.push(':');
    };

    if !schema.module.is_empty() {
        push_key(out, "module");
        write_json_string(out, &schema.module);
    }
    push_key(out, "key");
    write_json_string(out, &schema.key);

    push_key(out, "env");
    write_json_string(out, &schema.env);

    if !schema.legacy_keys.is_empty() {
        push_key(out, "legacyKeys");
        write_json_array(out, &schema.legacy_keys);
        push_key(out, "legacyEnvs");
        write_json_array(out, &schema.legacy_envs);
    }

    push_key(out, "type");
    write_json_string(out, &schema.value_type);

    if let Some(def) = &schema.default {
        push_key(out, "default");
        write_json_string(out, def);
    }

    push_key(out, "hasDefault");
    out.push_str(if schema.has_default { "true" } else { "false" });

    push_key(out, "required");
    out.push_str(if schema.required { "true" } else { "false" });

    push_key(out, "secret");
    out.push_str(if schema.secret { "true" } else { "false" });

    if !schema.description.is_empty() {
        push_key(out, "description");
        write_json_string(out, &schema.description);
    }

    if let Some(range) = &schema.range {
        push_key(out, "range");
        write_json_string(out, range);
    }

    out.push('}');
}

fn write_section_schema_json(out: &mut String, section: &SectionSchema) {
    out.push('{');
    out.push_str("\"module\":");
    write_json_string(out, &section.module);
    out.push_str(",\"path\":");
    write_json_string(out, &section.path);
    out.push_str(",\"capability\":");
    write_json_string(out, &section.capability);
    if let Some(dd) = &section.default_driver {
        out.push_str(",\"defaultDriver\":");
        write_json_string(out, dd);
    }
    if !section.drivers.is_empty() {
        out.push_str(",\"drivers\":[");
        for (idx, driver) in section.drivers.iter().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            write_json_string(out, driver);
        }
        out.push(']');
    }
    out.push_str(",\"keys\":[");
    for (idx, key) in section.keys.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        write_setting_schema_json(out, key);
    }
    out.push_str("]}");
}

/// Renders `settings` and `sections` as deterministic single-line JSON matching Go's
/// `config-schema --json` shape.
pub(crate) fn render_config_schema_json(
    settings: &[SettingSchema],
    sections: &[SectionSchema],
) -> String {
    let mut out = String::from("{\"settings\":[");
    for (idx, s) in settings.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        write_setting_schema_json(&mut out, s);
    }
    out.push(']');
    if !sections.is_empty() {
        out.push_str(",\"sections\":[");
        for (idx, sec) in sections.iter().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            write_section_schema_json(&mut out, sec);
        }
        out.push(']');
    }
    out.push('}');
    out
}

/// Renders `settings` and `sections` as deterministic YAML.
pub(crate) fn render_config_schema_yaml(
    settings: &[SettingSchema],
    sections: &[SectionSchema],
) -> String {
    let doc = ConfigSchemaOutput {
        settings: settings.to_vec(),
        sections: sections.to_vec(),
    };
    serde_norway::to_string(&doc).unwrap_or_default()
}

/// Renders `settings` and `sections` as an aligned table matching Go & Java `config-schema`.
pub(crate) fn render_config_schema_table(
    settings: &[SettingSchema],
    sections: &[SectionSchema],
) -> String {
    // The ALSO READ AS column (legacy keys, config-and-code contract section 8a) only when some
    // setting has one.
    let also_read = settings.iter().any(|s| !s.legacy_keys.is_empty());
    let mut rows: Vec<Vec<String>> = Vec::with_capacity(settings.len() + 1);
    let mut header: Vec<String> = ["KEY", "ENV", "TYPE", "DEFAULT", "FLAGS", "MODULE"]
        .into_iter()
        .map(str::to_owned)
        .collect();
    if also_read {
        header.push("ALSO READ AS".to_owned());
    }
    rows.push(header);
    for s in settings {
        let def = if s.has_default {
            s.default
                .as_deref()
                .filter(|d| !d.is_empty())
                .unwrap_or("[]")
                .to_owned()
        } else {
            "-".to_owned()
        };
        let mut row = vec![
            s.key.clone(),
            s.env.clone(),
            s.value_type.clone(),
            def,
            setting_flags(s),
            s.module.clone(),
        ];
        if also_read {
            row.push(if s.legacy_keys.is_empty() {
                "-".to_owned()
            } else {
                s.legacy_keys.join(",")
            });
        }
        rows.push(row);
    }
    for sec in sections {
        for k in &sec.keys {
            let full_key = format!("{}.instances.<name>.{}", sec.path, k.key);
            let def = if k.has_default {
                k.default.clone().unwrap_or_else(|| "-".to_owned())
            } else {
                "-".to_owned()
            };
            let mut row = vec![
                full_key.clone(),
                env_name(&full_key),
                k.value_type.clone(),
                def,
                setting_flags(k),
                sec.module.clone(),
            ];
            if also_read {
                row.push("-".to_owned());
            }
            rows.push(row);
        }
    }
    format_aligned_table(&rows)
}

fn setting_flags(s: &SettingSchema) -> String {
    match (s.required, s.secret) {
        (true, true) => "required,secret".to_owned(),
        (true, false) => "required".to_owned(),
        (false, true) => "secret".to_owned(),
        (false, false) => "-".to_owned(),
    }
}

/// Formats rows into left-aligned columns separated by two spaces, trimming trailing whitespace.
pub(crate) fn format_aligned_table<R: AsRef<[String]>>(rows: &[R]) -> String {
    let n = rows.first().map_or(0, |r| r.as_ref().len());
    let mut widths = vec![0usize; n];
    for row in rows {
        for (i, cell) in row.as_ref().iter().enumerate() {
            widths[i] = widths[i].max(cell.chars().count());
        }
    }
    let mut out = String::new();
    for row in rows {
        for (i, cell) in row.as_ref().iter().enumerate() {
            if i + 1 == n {
                out.push_str(cell);
            } else {
                out.push_str(cell);
                let pad = widths[i].saturating_sub(cell.chars().count()) + 2;
                for _ in 0..pad {
                    out.push(' ');
                }
            }
        }
        while out.ends_with(' ') {
            out.pop();
        }
        out.push('\n');
    }
    out
}
