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
use tokio::sync::{Mutex, RwLock};
use url::Url;

use crate::cookie_keys::decode_strict_b64url;
use crate::principal::Principal;

pub(crate) const MAX_TOKEN_LENGTH: usize = 16_384;
pub(crate) const CLOCK_SKEW_SECS: i64 = 60;
const MLDSA65_PUBLIC_KEY_LENGTH: usize = 1_952;
const MLDSA65_SIGNATURE_LENGTH: usize = 3_309;
/// How long the keys are used before they are read again.
const KEYS_LAST: SignedDuration = SignedDuration::from_hours(1);
/// The least time between two reads, so that made-up key ids do not each cost a platform call.
const REFETCH_AT_MOST_EVERY: SignedDuration = SignedDuration::from_mins(1);
/// The least time between two reads while no key was ever read.
const FIRST_READ_RETRY_AFTER: SignedDuration = SignedDuration::from_secs(5);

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

#[derive(Default)]
struct JwksState {
    discovery: Option<DiscoveryDoc>,
    keys: HashMap<String, PlatformKey>,
    fetched_at: Option<Timestamp>,
    last_attempt: Option<Timestamp>,
}

/// Shared OIDC discovery and JWKS cache for a FlowCatalyst platform issuer (sessions contract
/// sections 5.1 and 5.2).
///
/// The keys are read on first use, again after an hour, and again when a token names a key that is
/// not held, at most once a minute. The keys already read stay in use when a later read fails.
pub struct PlatformJwks(Arc<Inner>);

struct Inner {
    issuer: Url,
    /// The issuer as tokens name it: no trailing slash.
    issuer_text: String,
    allow_plain_http: bool,
    http: reqwest::Client,
    clock: Arc<dyn Clock>,
    /// Held while the platform is read, so that callers at the same time share one read.
    reading: Mutex<()>,
    /// Never held during a read.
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
        Ok(Self(Arc::new(Inner {
            issuer: parsed,
            issuer_text: trimmed,
            allow_plain_http,
            http,
            clock,
            reading: Mutex::new(()),
            state: RwLock::default(),
        })))
    }

    /// Returns the normalized issuer base URL (no trailing slash).
    #[must_use]
    pub fn issuer(&self) -> &str {
        &self.0.issuer_text
    }

    /// Injects a static JWKS document (for unit/conformance tests without network I/O).
    pub async fn load_static_jwks(&self, jwks_json: &Value) {
        let keys = parse_jwks(jwks_json);
        let now = self.0.clock.now();
        let mut st = self.0.state.write().await;
        st.keys = keys;
        st.fetched_at = Some(now);
        st.last_attempt = Some(now);
    }

    /// Injects a static discovery document (for tests).
    pub async fn load_static_discovery(&self, doc: DiscoveryDoc) {
        self.0.state.write().await.discovery = Some(doc);
    }

    /// The OIDC discovery document, read from `/.well-known/openid-configuration` on first use.
    /// A failed read is not kept.
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError::Unavailable`] if the document cannot be read, or is refused: another
    /// issuer, an endpoint that is missing, an authorization endpoint without https, a token or keys
    /// endpoint outside the issuer's origin, or no support of PKCE `S256`.
    pub async fn discovery(&self) -> Result<DiscoveryDoc, PlatformError> {
        if let Some(doc) = &self.0.state.read().await.discovery {
            return Ok(doc.clone());
        }
        let inner = Arc::clone(&self.0);
        detached(async move {
            let _reading = inner.reading.lock().await;
            inner.discovery().await
        })
        .await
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
        let now = self.0.clock.now();
        let (first_read, due) = {
            let st = self.0.state.read().await;
            let held = st.keys.get(kid);
            let fresh = st.fetched_at.is_some_and(|at| now < at + KEYS_LAST);
            if fresh && held.is_some() {
                return Ok(held.cloned());
            }
            let first_read = st.fetched_at.is_none();
            (
                first_read,
                first_read || !st.attempted_within(REFETCH_AT_MOST_EVERY, now),
            )
        };
        if due {
            let inner = Arc::clone(&self.0);
            let read = detached(async move { inner.refresh().await }).await;
            match read {
                Err(e) if first_read => return Err(e),
                Err(error) => {
                    tracing::warn!(%error, "the platform's keys could not be read again; keeping the keys already read");
                }
                Ok(()) => {}
            }
        }
        Ok(self.0.state.read().await.keys.get(kid).cloned())
    }

    /// Underlying reqwest client for token exchange.
    pub(crate) fn http(&self) -> &reqwest::Client {
        &self.0.http
    }
}

/// Runs a read of the platform to its end even when the caller goes away: what it reads is for
/// every caller, so a client that hangs up must neither cancel it nor leave the next one waiting.
async fn detached<T: Send + 'static>(
    read: impl Future<Output = Result<T, PlatformError>> + Send + 'static,
) -> Result<T, PlatformError> {
    tokio::spawn(read)
        .await
        .unwrap_or_else(|e| Err(PlatformError::Unavailable(e.to_string())))
}

impl JwksState {
    fn attempted_within(&self, time: SignedDuration, now: Timestamp) -> bool {
        self.last_attempt.is_some_and(|at| now < at + time)
    }
}

impl Inner {
    /// Reads the keys, unless another caller did while this one waited for its turn.
    async fn refresh(&self) -> Result<(), PlatformError> {
        let _reading = self.reading.lock().await;
        let now = self.clock.now();
        {
            let mut st = self.state.write().await;
            if st.fetched_at.is_none() {
                if st.attempted_within(FIRST_READ_RETRY_AFTER, now) {
                    return Err(PlatformError::Unavailable(
                        "the platform's keys could not be read moments ago".to_owned(),
                    ));
                }
            } else if st.attempted_within(REFETCH_AT_MOST_EVERY, now) {
                return Ok(());
            }
            st.last_attempt = Some(now);
        }
        let jwks_uri = self.discovery().await?.jwks_uri;
        let keys = parse_jwks(&self.get_json("jwks", &jwks_uri).await?);
        let mut st = self.state.write().await;
        st.keys = keys;
        st.fetched_at = Some(now);
        Ok(())
    }

    /// The discovery document; the caller holds `reading`.
    async fn discovery(&self) -> Result<DiscoveryDoc, PlatformError> {
        if let Some(doc) = &self.state.read().await.discovery {
            return Ok(doc.clone());
        }
        let url = format!("{}/.well-known/openid-configuration", self.issuer_text);
        let doc = self.checked(&self.get_json("discovery", &url).await?)?;
        self.state.write().await.discovery = Some(doc.clone());
        Ok(doc)
    }

    async fn get_json(&self, what: &str, url: &str) -> Result<Value, PlatformError> {
        let failed = |e| PlatformError::Unavailable(format!("{what} request failed: {e}"));
        let resp = self.http.get(url).send().await.map_err(failed)?;
        if !resp.status().is_success() {
            return Err(PlatformError::Unavailable(format!(
                "{what} returned HTTP {}",
                resp.status().as_u16()
            )));
        }
        let value: Value = resp
            .json()
            .await
            .map_err(|e| PlatformError::Unavailable(format!("invalid {what} JSON: {e}")))?;
        if !value.is_object() {
            return Err(PlatformError::Unavailable(format!(
                "{what} is not a JSON object"
            )));
        }
        Ok(value)
    }

    /// Checks the discovery document, so that a tampered one can send neither the browser, nor the
    /// login code, nor the read of the keys elsewhere.
    fn checked(&self, doc: &Value) -> Result<DiscoveryDoc, PlatformError> {
        let refused = |why: String| {
            PlatformError::Unavailable(format!(
                "the platform's discovery document is refused: {why}"
            ))
        };
        let text = |name: &str| doc.get(name).and_then(Value::as_str);
        let endpoint = |name: &str| {
            let value = text(name).ok_or_else(|| refused(format!("it names no {name}")))?;
            let url =
                Url::parse(value).map_err(|_| refused(format!("{name} is not an absolute URL")))?;
            Ok((value.to_owned(), url))
        };
        let issuer = text("issuer").unwrap_or_default().trim_end_matches('/');
        if issuer != self.issuer_text {
            return Err(refused(format!(
                "its issuer is '{issuer}', not the configured '{}'",
                self.issuer_text
            )));
        }
        let (authorization_endpoint, authorization_url) = endpoint("authorization_endpoint")?;
        let (token_endpoint, token_url) = endpoint("token_endpoint")?;
        let (jwks_uri, jwks_url) = endpoint("jwks_uri")?;
        if !self.is_safe_scheme(&authorization_url) {
            return Err(refused("authorization_endpoint must be https".to_owned()));
        }
        if !self.is_of_issuer(&token_url) || !self.is_of_issuer(&jwks_url) {
            return Err(refused(
                "token_endpoint and jwks_uri must be on the issuer's origin".to_owned(),
            ));
        }
        let methods = doc.get("code_challenge_methods_supported");
        if let Some(methods) = methods.and_then(Value::as_array)
            && !methods.iter().any(|m| m == "S256")
        {
            return Err(refused("it does not support PKCE S256".to_owned()));
        }
        let end_session_endpoint = text("end_session_endpoint")
            .filter(|value| {
                let safe = Url::parse(value).is_ok_and(|u| {
                    self.is_safe_scheme(&u)
                        && self.is_of_issuer(&u)
                        && u.username().is_empty()
                        && u.password().is_none()
                });
                if !safe {
                    tracing::warn!(
                        "the platform's end_session_endpoint is ignored: it must be https on the issuer's origin"
                    );
                }
                safe
            })
            .map(ToOwned::to_owned);
        Ok(DiscoveryDoc {
            issuer: issuer.to_owned(),
            authorization_endpoint,
            token_endpoint,
            jwks_uri,
            end_session_endpoint,
        })
    }

    fn is_safe_scheme(&self, url: &Url) -> bool {
        url.scheme() == "https" || (self.allow_plain_http && url.scheme() == "http")
    }

    fn is_of_issuer(&self, url: &Url) -> bool {
        url.origin() == self.issuer.origin()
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

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use std::sync::Mutex as StdMutex;
    use std::sync::atomic::{AtomicU32, Ordering};

    use axum::Router;
    use axum::extract::State;
    use axum::http::StatusCode;
    use axum::routing::get;
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use serde_json::json;
    use seroni_core::ManualClock;
    use tokio::net::TcpListener;
    use tokio::sync::Semaphore;
    use tokio::task::yield_now;

    use super::*;

    /// A platform that publishes one key, whose reads are counted and can be made to fail or wait.
    struct Platform {
        kid: StdMutex<&'static str>,
        /// The answer to a read of the keys, instead of them.
        broken: StdMutex<Option<(StatusCode, &'static str)>>,
        reads: AtomicU32,
        /// A read of the keys is answered with a permit of this.
        gate: Semaphore,
    }

    async fn keys(State(p): State<Arc<Platform>>) -> (StatusCode, String) {
        p.reads.fetch_add(1, Ordering::SeqCst);
        p.gate.acquire().await.unwrap().forget();
        if let Some((status, body)) = *p.broken.lock().unwrap() {
            return (status, body.to_owned());
        }
        let key = URL_SAFE_NO_PAD.encode(vec![7_u8; MLDSA65_PUBLIC_KEY_LENGTH]);
        let kid = *p.kid.lock().unwrap();
        let jwk = json!({"kty": "AKP", "alg": "ML-DSA-65", "kid": kid, "pub": key});
        (StatusCode::OK, json!({"keys": [jwk]}).to_string())
    }

    struct Rig {
        platform: Arc<Platform>,
        clock: Arc<ManualClock>,
        jwks: Arc<PlatformJwks>,
    }

    impl Rig {
        async fn start() -> Self {
            let platform = Arc::new(Platform {
                kid: StdMutex::new("k1"),
                broken: StdMutex::new(None),
                reads: AtomicU32::new(0),
                gate: Semaphore::new(1000),
            });
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let issuer = format!("http://{}", listener.local_addr().unwrap());
            let doc = document(&issuer).to_string();
            let router = Router::new()
                .route("/.well-known/openid-configuration", get(async || doc))
                .route("/jwks", get(keys))
                .with_state(Arc::clone(&platform));
            tokio::spawn(async move { axum::serve(listener, router).await });
            let start = "2026-12-22T10:00:00Z".parse().unwrap();
            let clock = Arc::new(ManualClock::starting_at(start));
            let timeout = Duration::from_secs(10);
            let jwks = PlatformJwks::new(issuer, timeout, clock.clone(), true).unwrap();
            Self {
                platform,
                clock,
                jwks: Arc::new(jwks),
            }
        }

        async fn holds(&self, kid: &str) -> Result<bool, PlatformError> {
            Ok(self.jwks.platform_key(kid).await?.is_some())
        }

        fn reads(&self) -> u32 {
            self.platform.reads.load(Ordering::SeqCst)
        }

        fn after(&self, seconds: i64) {
            self.clock.advance(SignedDuration::from_secs(seconds));
        }

        fn answer(&self, broken: Option<(StatusCode, &'static str)>) {
            *self.platform.broken.lock().unwrap() = broken;
        }
    }

    fn document(issuer: &str) -> Value {
        json!({
            "issuer": issuer,
            "authorization_endpoint": format!("{issuer}/authorize"),
            "token_endpoint": format!("{issuer}/token"),
            "jwks_uri": format!("{issuer}/jwks"),
            "end_session_endpoint": format!("{issuer}/logout"),
            "code_challenge_methods_supported": ["S256"],
        })
    }

    #[tokio::test]
    async fn the_keys_last_an_hour_and_outlive_a_failed_read() {
        let rig = Rig::start().await;
        assert!(rig.holds("k1").await.unwrap());
        rig.after(3599);
        assert!(rig.holds("k1").await.unwrap());
        assert_eq!(rig.reads(), 1);

        for (n, broken) in [(StatusCode::BAD_GATEWAY, ""), (StatusCode::OK, "<html>")]
            .into_iter()
            .enumerate()
        {
            rig.answer(Some(broken));
            rig.after(60);
            assert!(rig.holds("k1").await.unwrap(), "{broken:?}");
            assert!(rig.holds("k1").await.unwrap(), "{broken:?}");
            assert_eq!(rig.reads() as usize, 2 + n, "one failed read a minute");
        }

        rig.answer(None);
        *rig.platform.kid.lock().unwrap() = "k2";
        rig.after(60);
        assert!(!rig.holds("k1").await.unwrap(), "withdrawn by the platform");
        assert!(rig.holds("k2").await.unwrap());
    }

    #[tokio::test]
    async fn an_unknown_key_costs_one_read_a_minute() {
        let rig = Rig::start().await;
        assert!(rig.holds("k1").await.unwrap());
        *rig.platform.kid.lock().unwrap() = "k2";
        rig.after(59);
        assert!(!rig.holds("k2").await.unwrap());
        assert_eq!(rig.reads(), 1);
        rig.after(1);
        assert!(rig.holds("k2").await.unwrap());
        assert!(!rig.holds("made-up").await.unwrap());
        assert_eq!(rig.reads(), 2);
    }

    #[tokio::test]
    async fn a_failed_first_read_is_tried_again_after_five_seconds() {
        let rig = Rig::start().await;
        rig.answer(Some((StatusCode::BAD_GATEWAY, "")));
        assert!(rig.holds("k1").await.is_err());
        rig.answer(None);
        rig.after(4);
        assert!(rig.holds("k1").await.is_err());
        assert_eq!(rig.reads(), 1);
        rig.after(1);
        assert!(rig.holds("k1").await.unwrap());
    }

    #[tokio::test]
    async fn callers_share_a_read_and_one_that_goes_away_does_not_end_it() {
        let rig = Rig::start().await;
        rig.platform.gate.forget_permits(1000);
        let callers: Vec<_> = (0..5)
            .map(|_| {
                let jwks = Arc::clone(&rig.jwks);
                tokio::spawn(async move { jwks.platform_key("k1").await })
            })
            .collect();
        while rig.reads() == 0 {
            yield_now().await;
        }
        for caller in &callers {
            caller.abort();
        }
        for caller in callers {
            assert!(caller.await.unwrap_err().is_cancelled());
        }
        rig.platform.gate.add_permits(1);
        // the only permit: a second read would never be answered
        assert!(rig.holds("k1").await.unwrap());
        assert_eq!(rig.reads(), 1);
    }

    #[test]
    fn a_tampered_discovery_document_is_refused() {
        let issuer = "https://platform.example.test";
        let clock = Arc::new(ManualClock::starting_at(Timestamp::UNIX_EPOCH));
        let jwks = PlatformJwks::new(issuer, Duration::from_secs(1), clock, false).unwrap();
        let checked = |field: &str, value: Value| {
            let mut doc = document(issuer);
            doc[field] = value;
            jwks.0.checked(&doc)
        };
        let good = checked("issuer", json!(issuer)).unwrap();
        assert!(good.end_session_endpoint.is_some());
        for (field, value) in [
            ("issuer", json!("https://other.example.test")),
            ("authorization_endpoint", json!("javascript:alert(1)")),
            (
                "authorization_endpoint",
                json!("http://platform.example.test/a"),
            ),
            ("token_endpoint", json!("https://evil.example.test/token")),
            ("jwks_uri", json!("https://platform.example.test:8443/jwks")),
            ("jwks_uri", Value::Null),
            ("code_challenge_methods_supported", json!(["plain"])),
        ] {
            assert!(checked(field, value.clone()).is_err(), "{field} {value}");
        }
        for end in [
            "http://platform.example.test/logout",
            "https://evil.example.test/logout",
            "https://user@platform.example.test/logout",
        ] {
            let doc = checked("end_session_endpoint", json!(end)).unwrap();
            assert_eq!(doc.end_session_endpoint, None, "{end}");
        }
    }
}
