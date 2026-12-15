//! Long-running operations dispatch endpoint metadata and definition sync types
//! (`docs/contracts/long-running-operations.md` §§6.1, 10a, 14).
//!
//! Platform receiver wiring (`serve_long_runs`) lives in `seroni_logres::longrun`.

use serde::{Deserialize, Serialize};

use crate::event::{ENDED_EVENT_DESCRIPTION, ENDED_EVENT_NAME, ended_type};

/// Named dispatch endpoint dedicated to long-running operations:
/// `POST {flowcatalyst.receivers.path}/dispatch/long-runs`.
pub const ENDPOINT_NAME: &str = "long-runs";

/// Returns the dispatch-code pattern handled by the `long-runs` endpoint:
/// `{application}:long-run:*`.
#[must_use]
pub fn job_code_pattern(application: &str) -> String {
    format!("{application}:long-run:*")
}

/// Platform event-type definition synced for `{application}:long-run:run:ended`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LongRunEventTypeDef {
    /// Qualified event type code (`{application}:long-run:run:ended`).
    pub code: String,
    /// Human-readable display name.
    pub name: String,
    /// Description shown in the FlowCatalyst platform catalog.
    pub description: String,
}

/// Sync definitions contributed by the long-run module (contract §10a).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LongRunDefinitions {
    /// Event types contributed by `seroni-longrun` (`{application}:long-run:run:ended`).
    pub event_types: Vec<LongRunEventTypeDef>,
}

/// Returns the platform definitions for `application`'s long-running operations, including the
/// `{application}:long-run:run:ended` event type for definition sync.
#[must_use]
pub fn long_runs_definitions(application: &str) -> LongRunDefinitions {
    LongRunDefinitions {
        event_types: vec![LongRunEventTypeDef {
            code: ended_type(application),
            name: ENDED_EVENT_NAME.to_owned(),
            description: ENDED_EVENT_DESCRIPTION.to_owned(),
        }],
    }
}
