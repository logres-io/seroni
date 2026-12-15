//! Meter declarations, validation rules, and platform definition sync payloads
//! (`docs/contracts/metering.md` section 2).

use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

/// Platform definition sync category for meters (`POST /api/applications/{app}/meters/sync`).
pub const SYNC_CATEGORY: &str = "METERS";

/// Longest meter code in characters (`docs/contracts/metering.md` section 2).
pub const MAX_CODE_LENGTH: usize = 255;

/// Longest meter unit in characters (`[a-z][a-z0-9-]{0,31}`).
pub const MAX_UNIT_LENGTH: usize = 32;

/// Longest meter name in characters.
pub const MAX_NAME_LENGTH: usize = 100;

/// Longest meter description in characters.
pub const MAX_DESCRIPTION_LENGTH: usize = 1000;

fn code_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex literal is valid")]
        Regex::new(r"^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*:[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$")
            .expect("valid meter code regex")
    })
}

fn unit_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex literal is valid")]
        Regex::new(r"^[a-z][a-z0-9-]{0,31}$").expect("valid meter unit regex")
    })
}

/// Reports whether `code` is a valid four-segment meter code
/// `{application}:{subdomain}:{aggregate}:{meter}`, each segment `[a-z][a-z0-9-]*`, at most
/// [`MAX_CODE_LENGTH`] characters.
#[must_use]
pub fn is_valid_meter_code(code: &str) -> bool {
    code.len() <= MAX_CODE_LENGTH && code_regex().is_match(code)
}

/// Reports whether `unit` matches `[a-z][a-z0-9-]{0,31}` (for example `count`, `bytes`, `pages`).
#[must_use]
pub fn is_valid_unit(unit: &str) -> bool {
    unit.len() <= MAX_UNIT_LENGTH && unit_regex().is_match(unit)
}

/// A declared usage meter: a named additive quantity recorded by use cases and synced to the
/// FlowCatalyst platform (`docs/contracts/metering.md` section 2).
///
/// Construct with [`Meter::new`] and pass to [`crate::MeteringModule::new`]. Validation problems
/// (malformed code, wrong application prefix, duplicate code, invalid unit/name/description) are
/// collected and reported together at start-up by [`crate::MetersBuilder::build`].
///
/// A meter's unit never changes once synced: a new unit requires a new meter.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Meter {
    code: String,
    unit: String,
    name: String,
    description: String,
}

impl Meter {
    /// Declares a meter.
    ///
    /// - `code`: `{application}:{subdomain}:{aggregate}:{meter}`, each segment `[a-z][a-z0-9-]*`,
    ///   at most [`MAX_CODE_LENGTH`] characters, first segment matching this application's code.
    /// - `unit`: `[a-z][a-z0-9-]{0,31}` (for example `"count"`, `"bytes"`, `"pages"`).
    /// - `name`: 1 to [`MAX_NAME_LENGTH`] characters (non-blank).
    /// - `description`: at most [`MAX_DESCRIPTION_LENGTH`] characters.
    #[must_use]
    pub fn new(
        code: impl Into<String>,
        unit: impl Into<String>,
        name: impl Into<String>,
        description: impl Into<String>,
    ) -> Self {
        Self {
            code: code.into(),
            unit: unit.into(),
            name: name.into(),
            description: description.into(),
        }
    }

    /// The four-segment meter code.
    #[must_use]
    pub fn code(&self) -> &str {
        &self.code
    }

    /// The meter's unit label.
    #[must_use]
    pub fn unit(&self) -> &str {
        &self.unit
    }

    /// Human-readable meter name.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Human-readable meter description.
    #[must_use]
    pub fn description(&self) -> &str {
        &self.description
    }

    /// Converts this meter into its platform sync [`MeterDefinition`].
    #[must_use]
    pub fn definition(&self) -> MeterDefinition {
        MeterDefinition {
            code: self.code.clone(),
            name: self.name.clone(),
            description: self.description.clone(),
            unit: self.unit.clone(),
        }
    }

    /// Returns every validation problem on this meter, optionally checking that the code's first
    /// segment matches `application` (when `Some` and non-empty).
    #[must_use]
    pub fn problems(&self, application: Option<&str>) -> Vec<String> {
        let mut out = Vec::new();
        if !is_valid_meter_code(&self.code) {
            out.push(format!(
                "the code must be {{application}}:{{subdomain}}:{{aggregate}}:{{meter}}, each segment [a-z][a-z0-9-]*, at most {MAX_CODE_LENGTH} characters"
            ));
        } else if let Some(app) = application.filter(|a| !a.is_empty())
            && let Some((first, _)) = self.code.split_once(':')
            && first != app
        {
            out.push(format!(
                "the code names the application '{first}', not this application's '{app}': an application records only on its own meters"
            ));
        }
        if !is_valid_unit(&self.unit) {
            out.push(format!(
                "the unit {:?} must match [a-z][a-z0-9-]{{0,31}}, such as count, bytes or pages",
                self.unit
            ));
        }
        let trimmed_name_len = self.name.trim().chars().count();
        let name_len = self.name.chars().count();
        if trimmed_name_len == 0 || name_len > MAX_NAME_LENGTH {
            out.push(format!("the name is 1 to {MAX_NAME_LENGTH} characters"));
        }
        if self.description.chars().count() > MAX_DESCRIPTION_LENGTH {
            out.push(format!(
                "the description is at most {MAX_DESCRIPTION_LENGTH} characters"
            ));
        }
        out
    }
}

/// One meter definition sent to `POST /api/applications/{application}/meters/sync`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeterDefinition {
    /// Four-segment meter code.
    pub code: String,
    /// Human-readable display name.
    pub name: String,
    /// Human-readable description.
    pub description: String,
    /// Unit label (`[a-z][a-z0-9-]{0,31}`).
    pub unit: String,
}

/// Definition sync payload for category `METERS` (`docs/contracts/metering.md` section 2 & 15.11).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeterSyncPayload {
    /// Always `"METERS"`.
    pub category: String,
    /// Declared meter definitions in declaration order.
    pub meters: Vec<MeterDefinition>,
}

impl MeterSyncPayload {
    /// Returns whether no meters are declared (with no meters, sync sends nothing so existing
    /// platform meters are not retired).
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.meters.is_empty()
    }
}

/// Builds the platform definition sync payload (category `METERS`) for `meters`, in declaration
/// order.
#[must_use]
pub fn meter_definitions(meters: &[Meter]) -> MeterSyncPayload {
    MeterSyncPayload {
        category: SYNC_CATEGORY.to_owned(),
        meters: meters.iter().map(Meter::definition).collect(),
    }
}
