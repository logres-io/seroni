//! The JSON of the session and login records (sessions contract sections 6.1 and 6.2). It is the
//! same in every implementation of the framework, so that they can share a store.

use jiff::Timestamp;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use seroni_core::{PrincipalKind, instant_serde};

use crate::failure::is_same_origin_path;
use crate::principal::Principal;

const VERSION: u32 = 1;

/// A browser session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Session {
    /// Without scopes: a browser session has none.
    pub(crate) principal: Principal,
    pub(crate) auth_time: Timestamp,
    pub(crate) created_at: Timestamp,
    pub(crate) last_seen_at: Timestamp,
    pub(crate) absolute_expires_at: Timestamp,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionJson {
    v: u32,
    principal: PrincipalJson,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    home_client: Option<String>,
    #[serde(default, deserialize_with = "texts")]
    clients: Vec<String>,
    #[serde(default, deserialize_with = "texts")]
    applications: Vec<String>,
    #[serde(default, deserialize_with = "texts")]
    roles: Vec<String>,
    #[serde(with = "instant_serde")]
    auth_time: Timestamp,
    #[serde(with = "instant_serde")]
    created_at: Timestamp,
    #[serde(with = "instant_serde")]
    last_seen_at: Timestamp,
    #[serde(with = "instant_serde")]
    absolute_expires_at: Timestamp,
}

#[derive(Serialize, Deserialize)]
struct PrincipalJson {
    id: String,
    /// `USER` when absent.
    #[serde(default)]
    kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    email: Option<String>,
}

/// A list's texts; an element of another type is dropped.
fn texts<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    Ok(match Value::deserialize(d)? {
        Value::Array(items) => items
            .into_iter()
            .filter_map(|item| item.as_str().map(str::to_owned))
            .collect(),
        Value::String(text) => vec![text],
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::Object(_) => Vec::new(),
    })
}

fn non_empty(text: &str) -> Option<String> {
    (!text.is_empty()).then(|| text.to_owned())
}

impl Session {
    pub(crate) fn encode(&self) -> serde_json::Result<Vec<u8>> {
        let p = &self.principal;
        let kind = match p.kind {
            PrincipalKind::Service => "SERVICE",
            PrincipalKind::User | PrincipalKind::FieldWorker => "USER",
        };
        serde_json::to_vec(&SessionJson {
            v: VERSION,
            principal: PrincipalJson {
                id: p.id.clone(),
                kind: Some(kind.to_owned()),
                name: non_empty(&p.name),
                email: non_empty(&p.email),
            },
            tier: non_empty(&p.tier),
            home_client: non_empty(&p.home_client),
            clients: p.clients.clone(),
            applications: p.applications.clone(),
            roles: p.roles.clone(),
            auth_time: self.auth_time,
            created_at: self.created_at,
            last_seen_at: self.last_seen_at,
            absolute_expires_at: self.absolute_expires_at,
        })
    }

    /// `None` for a record of another version or without what a session needs.
    pub(crate) fn decode(raw: &[u8]) -> Option<Self> {
        let json: SessionJson = serde_json::from_slice(raw).ok()?;
        if json.v != VERSION || json.principal.id.trim().is_empty() {
            return None;
        }
        let kind = match json.principal.kind.as_deref() {
            Some("SERVICE") => PrincipalKind::Service,
            _ => PrincipalKind::User,
        };
        Some(Self {
            principal: Principal {
                id: json.principal.id,
                kind,
                name: json.principal.name.unwrap_or_default(),
                email: json.principal.email.unwrap_or_default(),
                tier: json.tier.unwrap_or_default(),
                home_client: json.home_client.unwrap_or_default(),
                clients: json.clients,
                applications: json.applications,
                roles: json.roles,
                scopes: Vec::new(),
            },
            auth_time: json.auth_time,
            created_at: json.created_at,
            last_seen_at: json.last_seen_at,
            absolute_expires_at: json.absolute_expires_at,
        })
    }
}

/// A sign-in under way.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Login {
    v: u32,
    pub(crate) state: String,
    pub(crate) nonce: String,
    pub(crate) code_verifier: String,
    pub(crate) return_to: String,
    #[serde(with = "instant_serde")]
    created_at: Timestamp,
}

impl Login {
    pub(crate) const fn new(
        state: String,
        nonce: String,
        code_verifier: String,
        return_to: String,
        created_at: Timestamp,
    ) -> Self {
        Self {
            v: VERSION,
            state,
            nonce,
            code_verifier,
            return_to,
            created_at,
        }
    }

    pub(crate) fn encode(&self) -> serde_json::Result<Vec<u8>> {
        serde_json::to_vec(self)
    }

    /// `None` for a record of another version or one that no sign-in could have written.
    pub(crate) fn decode(raw: &[u8]) -> Option<Self> {
        let login: Self = serde_json::from_slice(raw).ok()?;
        let whole = login.v == VERSION
            && ![&login.state, &login.nonce, &login.code_verifier]
                .iter()
                .any(|text| text.is_empty())
            && is_same_origin_path(&login.return_to);
        whole.then_some(login)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use serde_json::json;

    use super::*;

    /// The example of the contract, section 6.1.
    fn stored() -> Value {
        json!({
            "v": 1,
            "principal": {
                "id": "prn_1", "kind": "USER", "name": "Ann", "email": "ann@example.test",
            },
            "tier": "ANCHOR",
            "homeClient": "clt_1",
            "clients": ["*"],
            "applications": ["*"],
            "roles": ["ingestor:operator"],
            "authTime": "2026-10-13T08:00:00Z",
            "createdAt": "2026-10-13T08:00:03Z",
            "lastSeenAt": "2026-10-13T08:12:00Z",
            "absoluteExpiresAt": "2026-10-13T16:00:03Z",
        })
    }

    fn decode(value: &Value) -> Option<Session> {
        Session::decode(value.to_string().as_bytes())
    }

    fn encoded(session: &Session) -> Value {
        serde_json::from_slice(&session.encode().unwrap()).unwrap()
    }

    #[test]
    fn a_session_is_stored_as_the_contract_says() {
        let session = decode(&stored()).unwrap();
        assert_eq!(session.principal.home_client, "clt_1");
        assert_eq!(encoded(&session), stored());
    }

    #[test]
    fn what_a_principal_lacks_is_left_out_and_scopes_are_not_kept() {
        let mut session = decode(&stored()).unwrap();
        session.principal.name.clear();
        session.principal.tier.clear();
        session.principal.home_client.clear();
        session.principal.scopes = vec!["orders:order:read".to_owned()];
        let mut expected = stored();
        let fields = expected.as_object_mut().unwrap();
        fields.remove("tier");
        fields.remove("homeClient");
        fields["principal"].as_object_mut().unwrap().remove("name");
        assert_eq!(encoded(&session), expected);
    }

    #[test]
    fn a_session_is_read_leniently_but_not_another_version() {
        let mut value = stored();
        value["later"] = json!(true);
        value["roles"] = json!(["a:b", 7]);
        value["clients"] = Value::Null;
        value["principal"] = json!({"id": "prn_1"});
        let session = decode(&value).unwrap();
        assert_eq!(session.principal.kind, PrincipalKind::User);
        assert_eq!(session.principal.roles, ["a:b"]);
        assert!(session.principal.clients.is_empty());

        for (field, wrong) in [
            ("v", json!(2)),
            ("principal", json!({"id": " "})),
            ("lastSeenAt", json!("yesterday")),
        ] {
            let mut value = stored();
            value[field] = wrong;
            assert_eq!(decode(&value), None, "{field}");
        }
    }

    #[test]
    fn a_login_is_stored_as_the_contract_says() {
        let stored = json!({
            "v": 1, "state": "s", "nonce": "n", "codeVerifier": "c", "returnTo": "/ingestions",
            "createdAt": "2026-10-13T08:00:00Z",
        });
        let decode = |value: &Value| Login::decode(value.to_string().as_bytes());
        let login = decode(&stored).unwrap();
        let again: Value = serde_json::from_slice(&login.encode().unwrap()).unwrap();
        assert_eq!(again, stored);
        for (field, wrong) in [
            ("v", json!(2)),
            ("nonce", json!("")),
            ("returnTo", json!("//evil.example")),
        ] {
            let mut value = stored.clone();
            value[field] = wrong;
            assert_eq!(decode(&value), None, "{field}");
        }
    }
}
