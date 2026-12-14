//! Ed25519 push tickets (`EdDSA`), JWKS emission, and subscribe grant decisions
//! (push contract sections 6.1, 6.3, and 6.4).

use std::error::Error;
use std::fmt;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use jiff::{SignedDuration, Timestamp};
use rand::RngCore;
use ring::signature::{ED25519, Ed25519KeyPair, KeyPair, UnparsedPublicKey};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tarva_core::{ClientId, Context};
use tarva_http::HttpError;

use crate::topic::{TopicPattern, TopicRule};

/// Required `aud` claim for every push ticket.
pub const TICKET_AUDIENCE: &str = "tarva-push";
/// Default minted ticket lifetime (`2m`).
pub const TICKET_TTL: Duration = Duration::from_secs(120);
/// Maximum accepted ticket lifetime (`5m`).
pub const MAX_TICKET_TTL: Duration = Duration::from_secs(300);
/// Maximum topic patterns in one ticket.
pub const MAX_TICKET_TOPICS: usize = 100;

const MAX_TICKET_BYTES: usize = 64 * 1024;

/// One Ed25519 signing/verification key (`kid` + 32-byte seed).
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

/// Configured Ed25519 push ticket keys (current signing key first, optional previous key second).
pub struct TicketKeys {
    keys: Vec<TicketKey>,
}

impl TicketKeys {
    /// Parses `push.ticket.key` (`"<kid>:<base64url(32-byte seed)>[,<kid2>:<seed2>]"`).
    ///
    /// # Errors
    ///
    /// Returns an error string on invalid format, bad kid, wrong seed length, duplicate kid, or >2 keys.
    pub fn parse(text: &str) -> Result<Self, String> {
        let mut keys = Vec::new();
        for entry in text.split(',') {
            let trimmed = entry.trim();
            let Some((kid, seed_b64)) = trimmed.split_once(':') else {
                return Err(
                    "each key is <kid>:<base64url of a 32-byte Ed25519 seed>, the kid [A-Za-z0-9._-]{1,64}"
                        .to_owned(),
                );
            };
            if !valid_kid(kid) {
                return Err(
                    "each key is <kid>:<base64url of a 32-byte Ed25519 seed>, the kid [A-Za-z0-9._-]{1,64}"
                        .to_owned(),
                );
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

    /// Generates a new random `<kid>:<base64url(32-byte seed)>` entry.
    ///
    /// # Errors
    ///
    /// Returns an error if `kid` is invalid.
    pub fn generate(kid: &str) -> Result<String, String> {
        if !valid_kid(kid) {
            return Err("kid must match [A-Za-z0-9._-]{1,64}".to_owned());
        }
        let mut seed = [0_u8; 32];
        rand::rng().fill_bytes(&mut seed);
        Ok(format!("{kid}:{}", URL_SAFE_NO_PAD.encode(seed)))
    }

    /// Looks up a public key by `kid`.
    #[must_use]
    pub fn public_key(&self, kid: &str) -> Option<&[u8; 32]> {
        self.keys.iter().find(|k| k.kid == kid).map(|k| &k.public)
    }

    /// Emits the public JWKS JSON value (`GET /push/keys`), current key first.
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

    /// Signs `claims` as a compact `EdDSA` JWS using the active (first) key.
    ///
    /// # Errors
    ///
    /// Returns an error if serialization fails.
    pub fn sign(&self, claims: &TicketClaims) -> Result<String, String> {
        let key = self
            .keys
            .first()
            .ok_or_else(|| "no signing key configured".to_owned())?;
        let header = json!({ "alg": "EdDSA", "kid": key.kid });
        let h_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).map_err(|e| e.to_string())?);
        let c_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).map_err(|e| e.to_string())?);
        let signing_input = format!("{h_b64}.{c_b64}");
        let sig = key.key_pair.sign(signing_input.as_bytes());
        Ok(format!(
            "{signing_input}.{}",
            URL_SAFE_NO_PAD.encode(sig.as_ref())
        ))
    }

    /// Verifies one compact JWS ticket against this key set.
    ///
    /// # Errors
    ///
    /// Returns [`MalformedTicket`] only when the ticket is structurally malformed (answers HTTP 400).
    pub fn check(
        &self,
        raw: &str,
        check: &TicketCheck<'_>,
    ) -> Result<CheckedTicket, MalformedTicket> {
        check_ticket(raw, check, |kid| self.public_key(kid).copied())
    }
}

/// Error returned when a ticket is not a structurally valid 3-part compact JWS with JSON object header & claims.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MalformedTicket;

impl fmt::Display for MalformedTicket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("malformed push ticket")
    }
}

impl Error for MalformedTicket {}

/// Optional `cnf` key-confirmation claim binding a ticket to a DPoP key thumbprint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TicketCnf {
    /// RFC 7638 JWK thumbprint.
    pub jkt: String,
}

/// Claims encoded in an Ed25519 push ticket (push contract section 6.4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TicketClaims {
    /// Issuer (owning application code).
    pub iss: String,
    /// Audience (`"tarva-push"`).
    pub aud: String,
    /// Client identifier.
    pub client: String,
    /// Topic patterns granted by this ticket.
    pub topics: Vec<String>,
    /// Optional subject principal id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sub: Option<String>,
    /// Optional DPoP key binding.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cnf: Option<TicketCnf>,
    /// Issued-at Unix seconds.
    pub iat: i64,
    /// Expiration Unix seconds.
    pub exp: i64,
    /// Optional stream expiration Unix seconds.
    #[serde(rename = "stream-exp", skip_serializing_if = "Option::is_none")]
    pub stream_exp: Option<i64>,
}

/// Parameters for verifying a push ticket.
#[derive(Debug, Clone)]
pub struct TicketCheck<'a> {
    /// Expected issuer application code.
    pub application: &'a str,
    /// Current server clock time.
    pub now: Timestamp,
    /// Verified DPoP proof key thumbprint of the caller, if any.
    pub proof_key: Option<&'a str>,
    /// Maximum stream lifetime (`push.stream.max-lifetime`).
    pub max_lifetime: Duration,
}

/// Outcome of verifying one push ticket.
#[derive(Debug, Clone)]
pub struct CheckedTicket {
    /// Whether the ticket is valid and grants its patterns.
    pub valid: bool,
    /// Refusal reason (`alg`, `kid`, `signature`, `iss`, `aud`, `times`, `expired`, `client`,
    /// `topics`, `topic-outside-iss`, `cnf`, `stream-exp`, `client-mismatch`) when invalid.
    pub reason: Option<&'static str>,
    /// Client claimed by the ticket.
    pub client: String,
    /// Optional subject claimed by the ticket.
    pub sub: Option<String>,
    /// Parsed patterns named in the ticket (retained even on invalid tickets so matching topics
    /// receive `TICKET_INVALID` instead of `TOPIC_FORBIDDEN`).
    pub patterns: Vec<TopicPattern>,
    /// Effective stream expiration time.
    pub stream_exp: Timestamp,
}

/// Verifies a compact Ed25519 push ticket using `lookup_key(kid)`.
///
/// # Errors
///
/// Returns [`MalformedTicket`] when the ticket is not a 3-part compact JWS with JSON object header & claims.
pub fn check_ticket(
    raw: &str,
    check: &TicketCheck<'_>,
    lookup_key: impl Fn(&str) -> Option<[u8; 32]>,
) -> Result<CheckedTicket, MalformedTicket> {
    if raw.len() > MAX_TICKET_BYTES {
        return Err(MalformedTicket);
    }
    let parts: Vec<&str> = raw.split('.').collect();
    if parts.len() != 3 {
        return Err(MalformedTicket);
    }
    let header_bytes = URL_SAFE_NO_PAD
        .decode(parts[0])
        .map_err(|_| MalformedTicket)?;
    let claims_bytes = URL_SAFE_NO_PAD
        .decode(parts[1])
        .map_err(|_| MalformedTicket)?;
    let sig_bytes = URL_SAFE_NO_PAD
        .decode(parts[2])
        .map_err(|_| MalformedTicket)?;

    let header: Map<String, Value> = match serde_json::from_slice(&header_bytes)
        .map_err(|_| MalformedTicket)?
    {
        Value::Object(m) => m,
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) | Value::Array(_) => {
            return Err(MalformedTicket);
        }
    };
    let claims: Map<String, Value> = match serde_json::from_slice(&claims_bytes)
        .map_err(|_| MalformedTicket)?
    {
        Value::Object(m) => m,
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) | Value::Array(_) => {
            return Err(MalformedTicket);
        }
    };

    let patterns = extract_named_patterns(claims.get("topics"));
    let bad = |reason: &'static str, pats: Vec<TopicPattern>| {
        Ok(CheckedTicket {
            valid: false,
            reason: Some(reason),
            client: String::new(),
            sub: None,
            patterns: pats,
            stream_exp: Timestamp::UNIX_EPOCH,
        })
    };

    if header.get("alg").and_then(Value::as_str) != Some("EdDSA") || header.contains_key("crit") {
        return bad("alg", patterns);
    }
    let kid = header.get("kid").and_then(Value::as_str).unwrap_or("");
    let Some(pub_bytes) = lookup_key(kid) else {
        return bad("kid", patterns);
    };
    if sig_bytes.len() != 64 {
        return bad("signature", patterns);
    }
    let signing_input = format!("{}.{}", parts[0], parts[1]);
    let verifier = UnparsedPublicKey::new(&ED25519, &pub_bytes);
    if verifier
        .verify(signing_input.as_bytes(), &sig_bytes)
        .is_err()
    {
        return bad("signature", patterns);
    }

    if claims.get("iss").and_then(Value::as_str) != Some(check.application) {
        return bad("iss", patterns);
    }
    if claims.get("aud").and_then(Value::as_str) != Some(TICKET_AUDIENCE) {
        return bad("aud", patterns);
    }
    let Some(iat) = parse_epoch_secs(claims.get("iat")) else {
        return bad("times", patterns);
    };
    let Some(exp) = parse_epoch_secs(claims.get("exp")) else {
        return bad("times", patterns);
    };
    let max_ttl =
        SignedDuration::try_from(MAX_TICKET_TTL).unwrap_or_else(|_| SignedDuration::from_secs(300));
    if exp <= iat
        || exp.duration_since(iat) > max_ttl
        || iat > check.now + SignedDuration::from_secs(60)
    {
        return bad("times", patterns);
    }
    if check.now >= exp {
        return bad("expired", patterns);
    }

    let client = claims
        .get("client")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    if ClientId::try_from(client.as_str()).is_err() {
        return bad("client", patterns);
    }

    let Some(raw_topics) = claims.get("topics").and_then(Value::as_array) else {
        return bad("topics", patterns);
    };
    if raw_topics.is_empty()
        || raw_topics.len() > MAX_TICKET_TOPICS
        || patterns.len() != raw_topics.len()
    {
        return bad("topics", patterns);
    }
    for p in &patterns {
        if p.application() != check.application {
            return bad("topic-outside-iss", patterns);
        }
    }

    if let Some(cnf) = claims.get("cnf") {
        let jkt = cnf
            .as_object()
            .and_then(|m| m.get("jkt"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if jkt.is_empty() || check.proof_key != Some(jkt) {
            return bad("cnf", patterns);
        }
    }

    let max_life = SignedDuration::try_from(check.max_lifetime)
        .unwrap_or_else(|_| SignedDuration::from_secs(3600));
    let stream_exp = if let Some(se_val) = claims.get("stream-exp") {
        let Some(se) = parse_epoch_secs(Some(se_val)) else {
            return bad("stream-exp", patterns);
        };
        if check.now >= se {
            return bad("stream-exp", patterns);
        }
        se
    } else {
        exp + max_life
    };

    let sub = claims
        .get("sub")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    Ok(CheckedTicket {
        valid: true,
        reason: None,
        client,
        sub,
        patterns,
        stream_exp,
    })
}

/// Caller credentials supplied to `POST /push/subscriptions`.
#[derive(Debug, Clone)]
pub struct Credentials {
    /// Authenticated context.
    pub context: Context,
    /// Optional verified DPoP key thumbprint (`cnf.jkt`).
    pub proof_key: Option<String>,
    /// Optional credential expiry timestamp.
    pub expires_at: Option<Timestamp>,
}

/// One topic denied during subscription authorization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TopicDenial {
    /// Topic name.
    pub topic: String,
    /// Denial code (`TOPIC_FORBIDDEN` or `TICKET_INVALID`).
    pub code: String,
}

/// Result of authorizing a subscription request.
#[derive(Debug, Clone)]
pub struct GrantDecision {
    /// Effective client for the stream.
    pub client: String,
    /// Effective principal id for the stream, if any.
    pub principal: Option<String>,
    /// Granted topics.
    pub granted: Vec<String>,
    /// Denied topics with codes.
    pub denied: Vec<TopicDenial>,
    /// Effective stream expiry (whole UTC seconds).
    pub expires_at: Timestamp,
    /// Checked ticket diagnostics in request order.
    pub tickets: Vec<CheckedTicket>,
}

/// Authorizes subscription requests against declarative [`TopicRule`]s and Ed25519 [`TicketKeys`].
pub struct Granter {
    application: String,
    rules: Vec<TopicRule>,
    keys: Option<TicketKeys>,
    max_lifetime: Duration,
}

impl Granter {
    /// Creates a [`Granter`] for `application`.
    #[must_use]
    pub fn new(
        application: impl Into<String>,
        rules: Vec<TopicRule>,
        keys: Option<TicketKeys>,
        max_lifetime: Duration,
    ) -> Self {
        Self {
            application: application.into(),
            rules,
            keys,
            max_lifetime,
        }
    }

    /// Returns the public JWKS if ticket keys are configured.
    #[must_use]
    pub fn jwks_value(&self) -> Value {
        self.keys
            .as_ref()
            .map_or_else(|| json!({ "keys": [] }), TicketKeys::jwks_value)
    }

    /// Decides granted/denied topics, client, principal, and stream expiry (push contract 6.1–6.4).
    ///
    /// # Errors
    ///
    /// Returns:
    /// - `400 VALIDATION` on malformed ticket
    /// - `401 UNAUTHENTICATED` when unauthenticated with no valid ticket (and no public topics)
    /// - `403 CLIENT_FORBIDDEN` when requested client disagrees with credentials
    /// - `403 NO_TOPICS` (carrying checked `tickets` and `denied` via [`GrantOutcome`]) when zero topics granted.
    pub fn decide(
        &self,
        topics: &[String],
        raw_tickets: &[String],
        creds: Option<&Credentials>,
        want_client: Option<&str>,
        now: Timestamp,
    ) -> Result<GrantDecision, (HttpError, Vec<CheckedTicket>, Vec<TopicDenial>)> {
        let check = TicketCheck {
            application: &self.application,
            now,
            proof_key: creds.and_then(|c| c.proof_key.as_deref()),
            max_lifetime: self.max_lifetime,
        };
        let mut tickets = Vec::with_capacity(raw_tickets.len());
        for (i, raw) in raw_tickets.iter().enumerate() {
            let checked = match &self.keys {
                Some(ks) => ks.check(raw, &check),
                None => check_ticket(raw, &check, |_| None),
            };
            match checked {
                Ok(t) => tickets.push(t),
                Err(MalformedTicket) => {
                    return Err((
                        HttpError::validation(format!(
                            "tickets[{i}] is malformed: not a JWS compact with a JSON header and claims"
                        )),
                        tickets,
                        Vec::new(),
                    ));
                }
            }
        }

        let stream_client = if let Some(c) = creds {
            let client = c.context.client().as_str().to_owned();
            if let Some(want) = want_client
                && !want.is_empty()
                && want != client
            {
                return Err((
                    HttpError::forbidden(
                        "CLIENT_FORBIDDEN",
                        "the credentials cannot subscribe for the client named",
                    ),
                    tickets,
                    Vec::new(),
                ));
            }
            client
        } else {
            let found = tickets.iter().find_map(|t| {
                if t.valid && want_client.is_none_or(|w| w.is_empty() || t.client == w) {
                    Some(t.client.clone())
                } else {
                    None
                }
            });
            match found {
                Some(c) => c,
                None => {
                    return Err((
                        HttpError::unauthenticated(
                            "a subscribe without credentials needs a valid ticket",
                        ),
                        tickets,
                        Vec::new(),
                    ));
                }
            }
        };

        for t in &mut tickets {
            if t.valid && t.client != stream_client {
                t.valid = false;
                t.reason = Some("client-mismatch");
            }
        }

        let mut used = vec![false; tickets.len()];
        let mut granted = Vec::new();
        let mut denied = Vec::new();
        let ctx_opt = creds.map(|c| &c.context);

        for topic in topics {
            let segs: Vec<&str> = topic.split(':').collect();
            if self.rules.iter().any(|r| r.allows(ctx_opt, topic)) {
                granted.push(topic.clone());
                continue;
            }
            let mut code = "TOPIC_FORBIDDEN";
            let mut is_granted = false;
            for (i, t) in tickets.iter().enumerate() {
                if !t.patterns.iter().any(|p| p.matches_any(&segs)) {
                    continue;
                }
                if t.valid {
                    is_granted = true;
                    used[i] = true;
                    break;
                }
                code = "TICKET_INVALID";
            }
            if is_granted {
                granted.push(topic.clone());
            } else {
                denied.push(TopicDenial {
                    topic: topic.clone(),
                    code: code.to_owned(),
                });
            }
        }

        if granted.is_empty() {
            return Err((
                HttpError::forbidden("NO_TOPICS", "no topic was granted"),
                tickets,
                denied,
            ));
        }

        let max_life = SignedDuration::try_from(self.max_lifetime)
            .unwrap_or_else(|_| SignedDuration::from_secs(3600));
        let mut expires_at = now + max_life;
        if let Some(c) = creds
            && let Some(exp) = c.expires_at
            && exp < expires_at
        {
            expires_at = exp;
        }
        let mut principal = creds
            .and_then(|c| c.context.principal())
            .map(|p| p.as_str().to_owned());
        for (i, t) in tickets.iter().enumerate() {
            if used[i] {
                if t.stream_exp < expires_at {
                    expires_at = t.stream_exp;
                }
                if creds.is_none() && principal.is_none() {
                    principal.clone_from(&t.sub);
                }
            }
        }
        let expires_at = Timestamp::from_second(expires_at.as_second()).unwrap_or(expires_at);

        Ok(GrantDecision {
            client: stream_client,
            principal,
            granted,
            denied,
            expires_at,
            tickets,
        })
    }
}

fn valid_kid(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn extract_named_patterns(val: Option<&Value>) -> Vec<TopicPattern> {
    let Some(arr) = val.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(Value::as_str)
        .filter_map(|s| TopicPattern::parse(s).ok())
        .collect()
}

fn parse_epoch_secs(val: Option<&Value>) -> Option<Timestamp> {
    let v = val?;
    let secs = if let Some(i) = v.as_i64() {
        i
    } else {
        let f = v.as_f64()?;
        if !f.is_finite() || f.fract() != 0.0 {
            return None;
        }
        #[expect(clippy::cast_possible_truncation, reason = "checked finite integer")]
        let i = f as i64;
        i
    };
    Timestamp::new(secs, 0).ok()
}
