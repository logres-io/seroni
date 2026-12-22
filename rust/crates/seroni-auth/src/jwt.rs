//! JWT verification (RS256 and ML-DSA-65), OIDC discovery, and JWKS caching (sessions contract section 5).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use aws_lc_rs::signature::{ML_DSA_65, UnparsedPublicKey};
use jiff::{SignedDuration, Timestamp};
use reqwest::redirect::Policy;
use ring::signature::{RSA_PKCS1_2048_8192_SHA256, RsaPublicKeyComponents};
use serde_json::{Map, Value};
use seroni_core::{Clock, PrincipalKind};
use subtle::ConstantTimeEq;
use thiserror::Error;
use tokio::sync::RwLock;
use url::Url;

use crate::cookie_keys::decode_strict_b64url;
use crate::principal::Principal;

pub(crate) const MAX_TOKEN_LENGTH: usize = 16_384;
pub(crate) const CLOCK_SKEW_SECS: i64 = 60;
const MLDSA65_PUBLIC_KEY_LENGTH: usize = 1_952;
const MLDSA65_SIGNATURE_LENGTH: usize = 3_309;
const JWKS_TTL_SECS: i64 = 300;
const JWKS_MIN_REFRESH_SECS: i64 = 15;

/// Errors contacting or configuring the OIDC issuer / JWKS endpoint.
#[derive(Debug, Error)]
pub enum PlatformError {
    /// Issuer URL is invalid or uses plain `http://` outside local/test.
    #[error("invalid issuer URL: {0}")]
    InvalidIssuer(String),
    /// The platform discovery or JWKS endpoint cannot be reached.
    #[error("platform unavailable: {0}")]
    Unavailable(String),
}

/// Cached OIDC discovery document subset.
#[derive(Debug, Clone)]
pub struct DiscoveryDoc {
    /// Issuer identifier.
    pub issuer: String,
    /// OAuth 2.0 authorization endpoint.
    pub authorization_endpoint: String,
    /// OAuth 2.0 token endpoint.
    pub token_endpoint: String,
    /// JWKS URI.
    pub jwks_uri: String,
    /// Optional RP-initiated logout endpoint.
    pub end_session_endpoint: Option<String>,
}

/// RSA public key components (`n`, `e`) extracted from a JWK.
#[derive(Debug, Clone)]
pub struct RsaJwk {
    /// Big-endian modulus bytes.
    pub n: Vec<u8>,
    /// Big-endian exponent bytes.
    pub e: Vec<u8>,
}

impl RsaJwk {
    /// Parses an RSA public key from a JWK JSON object.
    #[must_use]
    pub fn from_jwk(obj: &Map<String, Value>) -> Option<Self> {
        if obj.get("kty")?.as_str()? != "RSA" {
            return None;
        }
        if !absent_or(obj, "use", "sig") || !absent_or(obj, "alg", "RS256") {
            return None;
        }
        let n_raw = decode_strict_b64url(obj.get("n")?.as_str()?)?;
        let e_raw = decode_strict_b64url(obj.get("e")?.as_str()?)?;
        let n = strip_leading_zeros(&n_raw);
        let e = strip_leading_zeros(&e_raw);
        if n.len() < 256 || e.is_empty() {
            return None;
        }
        Some(Self { n, e })
    }

    /// Verifies an RS256 signature over `signing_input`.
    #[must_use]
    pub fn verify_rs256(&self, signing_input: &[u8], signature: &[u8]) -> bool {
        let key = RsaPublicKeyComponents {
            n: self.n.as_slice(),
            e: self.e.as_slice(),
        };
        key.verify(&RSA_PKCS1_2048_8192_SHA256, signing_input, signature)
            .is_ok()
    }
}

fn absent_or(obj: &Map<String, Value>, member: &str, value: &str) -> bool {
    obj.get(member)
        .is_none_or(|v| v.is_null() || v.as_str() == Some(value))
}

/// A kept key of the platform, with the one algorithm it verifies (sessions contract section 5.2).
#[derive(Debug, Clone)]
enum PlatformKey {
    Rs256(RsaJwk),
    /// The raw public key.
    MlDsa65(Vec<u8>),
}

impl PlatformKey {
    fn from_jwk(obj: &Map<String, Value>) -> Option<Self> {
        match obj.get("kty")?.as_str()? {
            "RSA" => RsaJwk::from_jwk(obj).map(Self::Rs256),
            "AKP" => {
                if obj.get("alg")?.as_str()? != "ML-DSA-65"
                    || !absent_or(obj, "use", "sig")
                    || obj.contains_key("priv")
                {
                    return None;
                }
                let key = decode_strict_b64url(obj.get("pub")?.as_str()?)?;
                (key.len() == MLDSA65_PUBLIC_KEY_LENGTH).then_some(Self::MlDsa65(key))
            }
            _ => None,
        }
    }

    /// Whether `signature` is this key's over `signing_input`. A key is never tried with the
    /// other algorithm.
    fn verifies(&self, alg: Algorithm, signing_input: &[u8], signature: &[u8]) -> bool {
        match (self, alg) {
            (Self::Rs256(key), Algorithm::Rs256) => key.verify_rs256(signing_input, signature),
            (Self::MlDsa65(key), Algorithm::MlDsa65) => {
                signature.len() == MLDSA65_SIGNATURE_LENGTH
                    && UnparsedPublicKey::new(&ML_DSA_65, key)
                        .verify(signing_input, signature)
                        .is_ok()
            }
            (Self::Rs256(_), Algorithm::MlDsa65) | (Self::MlDsa65(_), Algorithm::Rs256) => false,
        }
    }
}

/// The algorithms a platform token may be signed with.
#[derive(Clone, Copy)]
enum Algorithm {
    Rs256,
    MlDsa65,
}

impl Algorithm {
    fn of(header: &Map<String, Value>) -> Option<Self> {
        match header.get("alg")?.as_str()? {
            "RS256" => Some(Self::Rs256),
            "ML-DSA-65" => Some(Self::MlDsa65),
            _ => None,
        }
    }
}

fn strip_leading_zeros(bytes: &[u8]) -> Vec<u8> {
    let first_non_zero = bytes.iter().position(|&b| b != 0).unwrap_or(bytes.len());
    bytes[first_non_zero..].to_vec()
}

struct JwksState {
    discovery: Option<DiscoveryDoc>,
    keys: HashMap<String, PlatformKey>,
    fetched_at: Option<Timestamp>,
    last_attempt: Option<Timestamp>,
}

/// Shared OIDC discovery and JWKS cache for a FlowCatalyst platform issuer.
pub struct PlatformJwks {
    issuer: String,
    http: reqwest::Client,
    clock: Arc<dyn Clock>,
    state: RwLock<JwksState>,
}

impl PlatformJwks {
    /// Creates a new platform client/cache for `issuer`.
    ///
    /// Plain `http://` issuers are refused unless `allow_plain_http` is `true` (local/test only).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError::InvalidIssuer`] on malformed URL or disallowed scheme.
    pub fn new(
        issuer: impl Into<String>,
        timeout: Duration,
        clock: Arc<dyn Clock>,
        allow_plain_http: bool,
    ) -> Result<Self, PlatformError> {
        let raw = issuer.into();
        let trimmed = raw.trim_end_matches('/').to_owned();
        let parsed = Url::parse(&trimmed)
            .map_err(|e| PlatformError::InvalidIssuer(format!("{trimmed}: {e}")))?;
        match parsed.scheme() {
            "https" => {}
            "http" if allow_plain_http => {}
            other => {
                return Err(PlatformError::InvalidIssuer(format!(
                    "scheme '{other}' is not allowed (use https)"
                )));
            }
        }
        let http = reqwest::Client::builder()
            .timeout(timeout)
            .redirect(Policy::none())
            .build()
            .map_err(|e| PlatformError::Unavailable(e.to_string()))?;
        Ok(Self {
            issuer: trimmed,
            http,
            clock,
            state: RwLock::new(JwksState {
                discovery: None,
                keys: HashMap::new(),
                fetched_at: None,
                last_attempt: None,
            }),
        })
    }

    /// Returns the normalized issuer base URL (no trailing slash).
    #[must_use]
    pub fn issuer(&self) -> &str {
        &self.issuer
    }

    /// Injects a static JWKS document (for unit/conformance tests without network I/O).
    pub async fn load_static_jwks(&self, jwks_json: &Value) {
        let keys = parse_jwks(jwks_json);
        let now = self.clock.now();
        let mut st = self.state.write().await;
        st.keys = keys;
        st.fetched_at = Some(now);
        st.last_attempt = Some(now);
    }

    /// Injects a static discovery document (for tests).
    pub async fn load_static_discovery(&self, doc: DiscoveryDoc) {
        let mut st = self.state.write().await;
        st.discovery = Some(doc);
    }

    /// Returns the OIDC discovery document, fetching `/.well-known/openid-configuration` if needed.
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError::Unavailable`] if the discovery document cannot be fetched or parsed.
    pub async fn discovery(&self) -> Result<DiscoveryDoc, PlatformError> {
        {
            let st = self.state.read().await;
            if let Some(doc) = &st.discovery {
                return Ok(doc.clone());
            }
        }
        let url = format!("{}/.well-known/openid-configuration", self.issuer);
        let resp =
            self.http.get(&url).send().await.map_err(|e| {
                PlatformError::Unavailable(format!("discovery request failed: {e}"))
            })?;
        if !resp.status().is_success() {
            return Err(PlatformError::Unavailable(format!(
                "discovery returned HTTP {}",
                resp.status().as_u16()
            )));
        }
        let val: Value = resp
            .json()
            .await
            .map_err(|e| PlatformError::Unavailable(format!("invalid discovery JSON: {e}")))?;
        let obj = val.as_object().ok_or_else(|| {
            PlatformError::Unavailable("discovery is not a JSON object".to_owned())
        })?;
        let issuer = obj
            .get("issuer")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim_end_matches('/')
            .to_owned();
        if issuer != self.issuer {
            return Err(PlatformError::Unavailable(format!(
                "discovery issuer '{issuer}' does not match configured '{}'",
                self.issuer
            )));
        }
        let authorization_endpoint = obj
            .get("authorization_endpoint")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                PlatformError::Unavailable("discovery missing authorization_endpoint".to_owned())
            })?
            .to_owned();
        let token_endpoint = obj
            .get("token_endpoint")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                PlatformError::Unavailable("discovery missing token_endpoint".to_owned())
            })?
            .to_owned();
        let jwks_uri = obj
            .get("jwks_uri")
            .and_then(Value::as_str)
            .ok_or_else(|| PlatformError::Unavailable("discovery missing jwks_uri".to_owned()))?
            .to_owned();
        let end_session_endpoint = obj
            .get("end_session_endpoint")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let doc = DiscoveryDoc {
            issuer,
            authorization_endpoint,
            token_endpoint,
            jwks_uri,
            end_session_endpoint,
        };
        let mut st = self.state.write().await;
        st.discovery = Some(doc.clone());
        Ok(doc)
    }

    /// Looks up a public RSA key by `kid`, refreshing JWKS if empty, expired, or unknown `kid`
    /// (subject to minimum refresh interval). `None` also when `kid` names an ML-DSA-65 key.
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError::Unavailable`] when keys have never been fetched and the fetch fails.
    pub async fn key(&self, kid: &str) -> Result<Option<RsaJwk>, PlatformError> {
        Ok(match self.platform_key(kid).await? {
            Some(PlatformKey::Rs256(key)) => Some(key),
            Some(PlatformKey::MlDsa65(_)) | None => None,
        })
    }

    async fn platform_key(&self, kid: &str) -> Result<Option<PlatformKey>, PlatformError> {
        let now = self.clock.now();
        {
            let st = self.state.read().await;
            if let Some(fetched) = st.fetched_at {
                let fresh = now < fetched + SignedDuration::from_secs(JWKS_TTL_SECS);
                if let Some(k) = st.keys.get(kid)
                    && fresh
                {
                    return Ok(Some(k.clone()));
                }
                // If already fetched recently and kid wasn't there, don't hammer the endpoint.
                if let Some(last) = st.last_attempt
                    && now < last + SignedDuration::from_secs(JWKS_MIN_REFRESH_SECS)
                {
                    return Ok(st.keys.get(kid).cloned());
                }
            }
        }
        self.refresh_jwks().await?;
        let st = self.state.read().await;
        Ok(st.keys.get(kid).cloned())
    }

    async fn refresh_jwks(&self) -> Result<(), PlatformError> {
        let jwks_uri = match self.discovery().await {
            Ok(doc) => doc.jwks_uri,
            Err(e) => {
                // Fall back to existing cached keys if we already had them.
                let st = self.state.read().await;
                if st.fetched_at.is_some() {
                    return Ok(());
                }
                return Err(e);
            }
        };
        let now = self.clock.now();
        {
            let mut st = self.state.write().await;
            st.last_attempt = Some(now);
        }
        let resp = match self.http.get(&jwks_uri).send().await {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                let st = self.state.read().await;
                if st.fetched_at.is_some() {
                    return Ok(());
                }
                return Err(PlatformError::Unavailable(format!(
                    "jwks returned HTTP {}",
                    r.status().as_u16()
                )));
            }
            Err(e) => {
                let st = self.state.read().await;
                if st.fetched_at.is_some() {
                    return Ok(());
                }
                return Err(PlatformError::Unavailable(format!(
                    "jwks request failed: {e}"
                )));
            }
        };
        let val: Value = resp
            .json()
            .await
            .map_err(|e| PlatformError::Unavailable(format!("invalid jwks JSON: {e}")))?;
        let keys = parse_jwks(&val);
        let mut st = self.state.write().await;
        st.keys = keys;
        st.fetched_at = Some(now);
        Ok(())
    }

    /// Underlying reqwest client for token exchange.
    pub(crate) fn http(&self) -> &reqwest::Client {
        &self.http
    }
}

fn parse_jwks(val: &Value) -> HashMap<String, PlatformKey> {
    let mut out = HashMap::new();
    let Some(arr) = val.get("keys").and_then(Value::as_array) else {
        return out;
    };
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(kid) = obj.get("kid").and_then(Value::as_str) else {
            continue;
        };
        if kid.is_empty() {
            continue;
        }
        if let Some(key) = PlatformKey::from_jwk(obj) {
            out.insert(kid.to_owned(), key);
        }
    }
    out
}

/// Verified JWT header + claims, or refusal reason.
pub(crate) enum CheckedJwt {
    Valid {
        header: Map<String, Value>,
        claims: Map<String, Value>,
    },
    Invalid(&'static str),
}

/// Verifies a compact JWS, signed with RS256 or ML-DSA-65, against `platform` (sessions contract section 5.5, steps 1–4).
pub(crate) async fn verify_jwt(
    token: &str,
    platform: &PlatformJwks,
) -> Result<CheckedJwt, PlatformError> {
    if token.is_empty() || token.len() > MAX_TOKEN_LENGTH {
        return Ok(CheckedJwt::Invalid("malformed"));
    }
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 || parts[0].is_empty() || parts[1].is_empty() {
        return Ok(CheckedJwt::Invalid("malformed"));
    }
    let Some(header) = decode_json_object(parts[0]) else {
        return Ok(CheckedJwt::Invalid("malformed"));
    };
    let Some(alg) = Algorithm::of(&header) else {
        return Ok(CheckedJwt::Invalid("alg"));
    };
    if header.contains_key("crit") {
        return Ok(CheckedJwt::Invalid("crit"));
    }
    let Some(kid) = header.get("kid").and_then(Value::as_str) else {
        return Ok(CheckedJwt::Invalid("kid"));
    };
    if kid.is_empty() {
        return Ok(CheckedJwt::Invalid("kid"));
    }
    let Some(key) = platform.platform_key(kid).await? else {
        return Ok(CheckedJwt::Invalid("unknown_kid"));
    };
    let Some(sig) = decode_strict_b64url(parts[2]) else {
        return Ok(CheckedJwt::Invalid("signature"));
    };
    if sig.is_empty() {
        return Ok(CheckedJwt::Invalid("signature"));
    }
    let signing_input = format!("{}.{}", parts[0], parts[1]);
    if !key.verifies(alg, signing_input.as_bytes(), &sig) {
        return Ok(CheckedJwt::Invalid("signature"));
    }
    let Some(claims) = decode_json_object(parts[1]) else {
        return Ok(CheckedJwt::Invalid("malformed"));
    };
    Ok(CheckedJwt::Valid { header, claims })
}

pub(crate) fn decode_json_object(part: &str) -> Option<Map<String, Value>> {
    let bytes = decode_strict_b64url(part)?;
    let val: Value = serde_json::from_slice(&bytes).ok()?;
    match val {
        Value::Object(m) => Some(m),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) | Value::Array(_) => {
            None
        }
    }
}

pub(crate) fn constant_time_eq(a: &str, b: &str) -> bool {
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

pub(crate) fn seconds_to_datetime(v: f64) -> Timestamp {
    if v.is_nan() || !(-1e12..=1e12).contains(&v) {
        let secs = if v > 0.0 { 1_i64 << 40 } else { 0 };
        return Timestamp::new(secs, 0)
            .ok()
            .unwrap_or(Timestamp::UNIX_EPOCH);
    }
    #[expect(
        clippy::cast_possible_truncation,
        reason = "range checked within +-1e12"
    )]
    let secs = v.floor() as i64;
    Timestamp::new(secs, 0)
        .ok()
        .unwrap_or(Timestamp::UNIX_EPOCH)
}

pub(crate) fn check_times(claims: &Map<String, Value>, now: Timestamp) -> Option<&'static str> {
    let skew = SignedDuration::from_secs(CLOCK_SKEW_SECS);
    let exp = claims.get("exp").and_then(Value::as_f64)?;
    if now >= seconds_to_datetime(exp) + skew {
        return Some("expired");
    }
    if let Some(v) = claims.get("nbf") {
        let Some(nbf) = v.as_f64() else {
            return Some("not_yet_valid");
        };
        if now < seconds_to_datetime(nbf) - skew {
            return Some("not_yet_valid");
        }
    }
    if let Some(v) = claims.get("iat") {
        let Some(iat) = v.as_f64() else {
            return Some("iat");
        };
        if seconds_to_datetime(iat) > now + skew {
            return Some("iat");
        }
    }
    None
}

/// Wrapper for [`check_times`] that treats a missing `exp` as `"expired"`.
pub(crate) fn check_times_strict(
    claims: &Map<String, Value>,
    now: Timestamp,
) -> Option<&'static str> {
    if !claims.get("exp").is_some_and(Value::is_number) {
        return Some("expired");
    }
    check_times(claims, now)
}

pub(crate) fn claim_str<'a>(claims: &'a Map<String, Value>, key: &str) -> &'a str {
    claims.get(key).and_then(Value::as_str).unwrap_or("")
}

pub(crate) fn claim_strings(val: Option<&Value>) -> Vec<String> {
    match val {
        Some(Value::String(s)) => vec![s.clone()],
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|e| e.as_str().map(ToOwned::to_owned))
            .collect(),
        Some(Value::Null | Value::Bool(_) | Value::Number(_) | Value::Object(_)) | None => {
            Vec::new()
        }
    }
}

/// Applies sessions contract section 5.5 steps 5–12 to an `id_token`.
pub(crate) fn check_id_token(
    claims: &Map<String, Value>,
    issuer: &str,
    client_id: &str,
    nonce: &str,
    now: Timestamp,
) -> Option<&'static str> {
    if claim_str(claims, "iss") != issuer {
        return Some("iss");
    }
    let aud = claims.get("aud")?;
    let is_str = aud.is_string();
    let is_arr = aud.is_array();
    let audiences = claim_strings(Some(aud));
    if (!is_str && !is_arr) || !audiences.iter().any(|a| a == client_id) {
        return Some("aud");
    }
    if is_arr && audiences.len() > 1 && !claims.contains_key("azp") {
        return Some("azp");
    }
    if let Some(azp) = claims.get("azp")
        && azp.as_str() != Some(client_id)
    {
        return Some("azp");
    }
    if let Some(r) = check_times_strict(claims, now) {
        return Some(r);
    }
    let presented = claim_str(claims, "nonce");
    if presented.is_empty() || !constant_time_eq(presented, nonce) {
        return Some("nonce");
    }
    if claim_str(claims, "sub").is_empty() {
        return Some("sub");
    }
    if claims.contains_key("token_use") {
        return Some("token_use");
    }
    None
}

/// Translates a verified JWT's raw claim map into a [`Principal`] (`docs/contracts/standalone.md` §3).
///
/// `with_scopes` is `true` for bearer access tokens and `false` for OIDC ID tokens. Return `None`
/// to refuse the token with reason `"sub"`.
pub type ClaimsMapper = Arc<dyn Fn(&Map<String, Value>, bool) -> Option<Principal> + Send + Sync>;

/// Returns the default FlowCatalyst [`ClaimsMapper`].
#[must_use]
pub fn default_claims_mapper() -> ClaimsMapper {
    Arc::new(principal_of)
}

/// Applies sessions contract section 5.6 (and MCP contract §4.4 for resource audiences) to an
/// access token. When `required_token_use` is `Some(val)` (default `Some("api")`), `token_use`
/// must equal `val`; pass `None` for standard OIDC providers that omit `token_use`.
pub(crate) fn check_access_token_audiences(
    claims: &Map<String, Value>,
    issuer: &str,
    accepted_audiences: &[&str],
    required_token_use: Option<&str>,
    now: Timestamp,
) -> Option<&'static str> {
    if claim_str(claims, "iss") != issuer {
        return Some("iss");
    }
    let Some(aud) = claims.get("aud") else {
        return Some("aud");
    };
    let is_str = aud.is_string();
    let is_arr = aud.is_array();
    let audiences = claim_strings(Some(aud));
    if (!is_str && !is_arr)
        || !audiences
            .iter()
            .any(|a| accepted_audiences.contains(&a.as_str()))
    {
        return Some("aud");
    }
    if let Some(r) = check_times_strict(claims, now) {
        return Some(r);
    }
    if let Some(expected) = required_token_use
        && !expected.is_empty()
        && claim_str(claims, "token_use") != expected
    {
        return Some("token_use");
    }
    if claim_str(claims, "sub").is_empty() {
        return Some("sub");
    }
    None
}

/// Builds a [`Principal`] from verified claims (`with_scopes = true` only for access tokens).
pub(crate) fn principal_of(claims: &Map<String, Value>, with_scopes: bool) -> Option<Principal> {
    let sub = claim_str(claims, "sub");
    if sub.trim().is_empty() {
        return None;
    }
    let kind = if claim_str(claims, "type") == "SERVICE" {
        PrincipalKind::Service
    } else {
        PrincipalKind::User
    };
    let mut scopes = Vec::new();
    if with_scopes {
        for s in claim_str(claims, "scope").split(' ') {
            if !s.trim().is_empty() && !scopes.iter().any(|existing| existing == s) {
                scopes.push(s.to_owned());
            }
        }
    }
    Some(Principal {
        id: sub.to_owned(),
        kind,
        name: claim_str(claims, "name").to_owned(),
        email: claim_str(claims, "email").to_owned(),
        tier: claim_str(claims, "tier").to_owned(),
        home_client: claim_str(claims, "client_id").to_owned(),
        clients: claim_strings(claims.get("clients")),
        applications: claim_strings(claims.get("applications")),
        roles: claim_strings(claims.get("roles")),
        scopes,
    })
}
