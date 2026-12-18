//! Ed25519 push tickets (`EdDSA`): the keys a service holds in `push.ticket.key`, the JWKS of their
//! public halves, and the signing of a ticket (push contract section 6.4 and section 18).
//!
//! A service mints tickets and never verifies them: the Logres push gateway verifies them with the
//! JWKS the service syncs to it.

use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::RngCore;
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Required `aud` claim for every push ticket.
pub const TICKET_AUDIENCE: &str = "fw-push";
/// Lifetime of a minted ticket (`2m`).
pub const TICKET_TTL: Duration = Duration::from_secs(120);
/// Most topic patterns one ticket grants.
pub const MAX_TICKET_TOPICS: usize = 100;

const KEY_FORMAT: &str =
    "each key is <kid>:<base64url of a 32-byte Ed25519 seed>, the kid [A-Za-z0-9._-]{1,64}";

/// One Ed25519 signing key (`kid` + 32-byte seed).
pub struct TicketKey {
    kid: String,
    key_pair: Ed25519KeyPair,
    public: [u8; 32],
}

impl TicketKey {
    /// Returns the key id.
    #[must_use]
    pub fn kid(&self) -> &str {
        &self.kid
    }

    /// Returns the 32-byte Ed25519 public key.
    #[must_use]
    pub const fn public_bytes(&self) -> &[u8; 32] {
        &self.public
    }
}

/// The Ed25519 keys of `push.ticket.key`: the signing key first, optionally the previous key
/// second (kept in the JWKS so tickets signed with it stay valid until they expire).
pub struct TicketKeys {
    keys: Vec<TicketKey>,
}

impl TicketKeys {
    /// Parses `push.ticket.key` (`"<kid>:<base64url(32-byte seed)>[,<kid2>:<seed2>]"`).
    ///
    /// # Errors
    ///
    /// An error string on a bad format, a bad kid, a seed that is not 32 bytes, a kid given twice,
    /// or more than two keys.
    pub fn parse(text: &str) -> Result<Self, String> {
        let mut keys = Vec::new();
        for entry in text.split(',') {
            let trimmed = entry.trim();
            let Some((kid, seed_b64)) = trimmed.split_once(':') else {
                return Err(KEY_FORMAT.to_owned());
            };
            if !valid_kid(kid) {
                return Err(KEY_FORMAT.to_owned());
            }
            let raw = URL_SAFE_NO_PAD.decode(seed_b64.trim()).map_err(|_| {
                format!("key '{kid}' is not the base64url of a 32-byte Ed25519 seed")
            })?;
            let seed: [u8; 32] = raw.as_slice().try_into().map_err(|_| {
                format!("key '{kid}' is not the base64url of a 32-byte Ed25519 seed")
            })?;
            if keys.iter().any(|k: &TicketKey| k.kid == kid) {
                return Err(format!("the kid '{kid}' is given twice"));
            }
            let kp = Ed25519KeyPair::from_seed_unchecked(&seed)
                .map_err(|_| format!("invalid Ed25519 seed for key '{kid}'"))?;
            let pub_bytes: [u8; 32] = kp
                .public_key()
                .as_ref()
                .try_into()
                .map_err(|_| "unexpected Ed25519 public key length".to_owned())?;
            keys.push(TicketKey {
                kid: kid.to_owned(),
                key_pair: kp,
                public: pub_bytes,
            });
        }
        if keys.is_empty() {
            return Err("at least one Ed25519 key is required".to_owned());
        }
        if keys.len() > 2 {
            return Err("at most two keys: the current one and the previous one".to_owned());
        }
        Ok(Self { keys })
    }

    /// Generates a new random `<kid>:<base64url(32-byte seed)>` entry for `push.ticket.key`.
    ///
    /// # Errors
    ///
    /// An error string when `kid` is not `[A-Za-z0-9._-]{1,64}`.
    pub fn generate(kid: &str) -> Result<String, String> {
        if !valid_kid(kid) {
            return Err("kid must match [A-Za-z0-9._-]{1,64}".to_owned());
        }
        let mut seed = [0_u8; 32];
        rand::rng().fill_bytes(&mut seed);
        Ok(format!("{kid}:{}", URL_SAFE_NO_PAD.encode(seed)))
    }

    /// The public JWKS (`{"keys":[...]}`), the signing key first: what the gateway verifies this
    /// service's tickets with. It holds public keys only, never a seed.
    #[must_use]
    pub fn jwks_value(&self) -> Value {
        let items: Vec<Value> = self
            .keys
            .iter()
            .map(|k| {
                json!({
                    "kty": "OKP",
                    "crv": "Ed25519",
                    "kid": k.kid,
                    "x": URL_SAFE_NO_PAD.encode(k.public),
                    "alg": "EdDSA",
                    "use": "sig",
                })
            })
            .collect();
        json!({ "keys": items })
    }

    /// Signs `claims` as a compact `EdDSA` JWS with the signing (first) key. The header is
    /// `{"alg":"EdDSA","kid":<kid>}` and the payload is the claims in their declared order.
    ///
    /// # Errors
    ///
    /// An error string when the claims cannot be serialised.
    pub fn sign(&self, claims: &TicketClaims) -> Result<String, String> {
        #[derive(Serialize)]
        struct Header<'a> {
            alg: &'static str,
            kid: &'a str,
        }
        let key = self
            .keys
            .first()
            .ok_or_else(|| "no signing key configured".to_owned())?;
        let header = Header {
            alg: "EdDSA",
            kid: &key.kid,
        };
        let h_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).map_err(|e| e.to_string())?);
        let c_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).map_err(|e| e.to_string())?);
        let signing_input = format!("{h_b64}.{c_b64}");
        let sig = key.key_pair.sign(signing_input.as_bytes());
        Ok(format!(
            "{signing_input}.{}",
            URL_SAFE_NO_PAD.encode(sig.as_ref())
        ))
    }
}

/// The optional `cnf` key-confirmation claim binding a ticket to a DPoP key thumbprint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TicketCnf {
    /// RFC 7638 JWK thumbprint.
    pub jkt: String,
}

/// The claims of an Ed25519 push ticket, serialised in this order (push contract section 6.4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TicketClaims {
    /// Issuer (the application code).
    pub iss: String,
    /// Audience (`"fw-push"`).
    pub aud: String,
    /// Client identifier.
    pub client: String,
    /// Topic patterns granted by the ticket.
    pub topics: Vec<String>,
    /// Subject principal id, omitted when there is none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sub: Option<String>,
    /// DPoP key binding, omitted when there is none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cnf: Option<TicketCnf>,
    /// Issued-at Unix seconds.
    pub iat: i64,
    /// Expiration Unix seconds.
    pub exp: i64,
    /// Latest Unix second the stream may live, omitted for the gateway's default.
    #[serde(rename = "stream-exp", skip_serializing_if = "Option::is_none")]
    pub stream_exp: Option<i64>,
}

fn valid_kid(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}
