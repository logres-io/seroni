//! Authenticated principal, session snapshot, and request authentication source.

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use seroni_core::{ClientId, PrincipalKind};

/// How a request authenticated (sessions-and-login contract section 7).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AuthSource {
    /// Browser cookie session (`__Host-fw_session`).
    Session,
    /// Platform bearer access token (`Authorization: Bearer ...`, `token_use=api`).
    Bearer,
    /// Field-worker DPoP token (`Authorization: DPoP ...` + `DPoP` proof).
    Field,
}

/// Platform principal described by an `id_token` or `api` access token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Principal {
    /// Principal id (`sub` claim), for example `prn_0HZXEQ5Y8JY5Z`.
    pub id: String,
    /// Person or service account (`type` claim).
    pub kind: PrincipalKind,
    /// Display name, empty when absent.
    #[serde(default)]
    pub name: String,
    /// Email address, empty when absent.
    #[serde(default)]
    pub email: String,
    /// Platform tier (`ANCHOR`, `PARTNER`, `CLIENT`), empty when absent.
    #[serde(default)]
    pub tier: String,
    /// Platform id of the principal's home client (`client_id` claim), empty when absent.
    #[serde(default)]
    pub home_client: String,
    /// Clients the principal may act for (`"*"`, `"<id>:<identifier>"`, or `"<id>"`).
    #[serde(default)]
    pub clients: Vec<String>,
    /// Applications the principal may use (`"*"` or `"<id>:<code>"`).
    #[serde(default)]
    pub applications: Vec<String>,
    /// Platform roles (`"<application>:<role>"`).
    #[serde(default)]
    pub roles: Vec<String>,
    /// Bearer access token scopes (`scope` claim); empty for browser sessions.
    #[serde(default)]
    pub scopes: Vec<String>,
}

impl Principal {
    /// Reports whether this principal may act for `client` (platform id or client identifier).
    #[must_use]
    pub fn may_act_for(&self, client: &str) -> bool {
        if client.is_empty() {
            return false;
        }
        for entry in &self.clients {
            if entry == "*" || entry == client {
                return true;
            }
            if let Some((before, after)) = entry.split_once(':')
                && (before == client || after == client)
            {
                return true;
            }
        }
        false
    }

    /// Reports whether this principal may use `application_code`.
    #[must_use]
    pub fn may_use(&self, application_code: &str) -> bool {
        if application_code.is_empty() {
            return false;
        }
        for entry in &self.applications {
            if entry == "*" {
                return true;
            }
            let code = entry
                .split_once(':')
                .map_or(entry.as_str(), |(_, after)| after);
            if code == application_code {
                return true;
            }
        }
        false
    }

    /// Returns the client identifier for `home_client` from `"<home_client>:<identifier>"`.
    #[must_use]
    pub fn home_client_identifier(&self) -> Option<&str> {
        if self.home_client.is_empty() {
            return None;
        }
        for entry in &self.clients {
            if let Some((before, after)) = entry.split_once(':')
                && before == self.home_client
                && !after.is_empty()
            {
                return Some(after);
            }
        }
        None
    }

    /// Reports whether this principal holds `role` (`"<application>:<role>"`).
    #[must_use]
    pub fn has_role(&self, role: &str) -> bool {
        self.roles.iter().any(|r| r == role)
    }

    /// Reports whether this principal holds `scope` (exact match).
    #[must_use]
    pub fn has_scope(&self, scope: &str) -> bool {
        self.scopes.iter().any(|s| s == scope)
    }

    /// Reports whether this principal is an `ANCHOR`-tier operator.
    #[must_use]
    pub fn is_operator(&self) -> bool {
        self.tier == "ANCHOR"
    }
}

/// Active browser session returned by `Sessions::current`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthenticatedSession {
    /// Authenticated principal.
    pub principal: Principal,
    /// Effective client for this session.
    pub client: ClientId,
    /// Effective permissions mapped for this session.
    pub permissions: Vec<String>,
    /// Authentication timestamp.
    pub auth_time: Timestamp,
    /// Absolute expiration timestamp.
    pub expires_at: Timestamp,
    /// Idle expiration timestamp.
    pub idle_expires_at: Timestamp,
}
