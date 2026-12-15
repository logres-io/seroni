//! Field-worker DPoP authentication (sessions-and-login contract section 15, RFC 9449).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use jiff::{SignedDuration, Timestamp};
use ring::signature::{ECDSA_P256_SHA256_FIXED, UnparsedPublicKey};
use serde_json::{Map, Value};
use seroni_core::{BoxFuture, ClientId, Clock};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;
use zeroize::Zeroizing;

use crate::cookie_keys::{CookieKeys, decode_strict_b64url};
use crate::jwt::{
    CheckedJwt, MAX_TOKEN_LENGTH, PlatformJwks, check_times_strict, claim_str, claim_strings,
    constant_time_eq, decode_json_object, seconds_to_datetime, verify_jwt,
};

const FIELD_TOKEN_TYPE: &str = "logres-field+jwt";
const LEGACY_FIELD_TOKEN_TYPE: &str = "fc-field+jwt";
const FIELD_SUB_PREFIX: &str = "fwu_";
const DEFAULT_PROOF_WINDOW_SECS: i64 = 24 * 60 * 60;
const MAX_JTI_LENGTH: usize = 256;
const FIELD_NONCE_INFO: &[u8] = b"fw-field-nonce";
const NONCE_BUCKET_SECS: u64 = 300;
const NONCE_MAC_BYTES: usize = 16;
const FIELD_NONCE_LEN: usize = 8 + NONCE_MAC_BYTES;

/// Default replay-cache window for DPoP `(jkt, jti)` pairs (15 minutes).
pub const FIELD_REPLAY_WINDOW: Duration = Duration::from_secs(15 * 60);

/// Who acts as a field worker when impersonating (`act` claim, RFC 8693).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldActor {
    /// Actor subject id (`sub`).
    pub id: String,
    /// Actor type (`"field_worker"` or `"principal"`).
    pub actor_type: String,
    /// Actor display name.
    pub name: String,
}

/// Verified field worker on a verified DPoP device (contract section 15.5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldPrincipal {
    /// Worker principal id (`sub`, `fwu_...`).
    pub worker_id: String,
    /// Worker code (`worker_code`).
    pub worker_code: String,
    /// Display name (`name`).
    pub name: String,
    /// Platform client id (`client_id`, `clt_...`).
    pub client_id: String,
    /// Client identifier (`client_identifier`, used as [`ClientId`]).
    pub client_identifier: String,
    /// Application code (`aud`).
    pub app_code: String,
    /// Enrolled device id (`device_id`); empty when `UNENROLLED`.
    pub device_id: String,
    /// Device mode (`PERSONAL`, `SHARED`, `UNENROLLED`).
    pub device_mode: String,
    /// Authentication method references (`amr`).
    pub amr: Vec<String>,
    /// Authentication timestamp (`auth_time`).
    pub auth_time: Option<Timestamp>,
    /// Login family / session id (`sid`).
    pub session_id: String,
    /// Access token expiry (`exp`).
    pub expires_at: Timestamp,
    /// Impersonation actor (`act`), if present.
    pub actor: Option<FieldActor>,
    /// Whether this is a test identity (`test`).
    pub test: bool,
    /// Linked platform user id (`linked_principal_id`), audit-only.
    pub linked_principal_id: String,
    /// RFC 7638 JWK thumbprint of the bound device key (`cnf.jkt`).
    pub key_thumbprint: String,
}

/// Errors resolving a field worker's permissions or talking to the replay cache.
#[derive(Debug, Error)]
pub enum FieldError {
    /// Underlying lookup or replay store failed (answers HTTP 503).
    #[error("{0}")]
    Unavailable(String),
}

/// Maps a verified [`FieldPrincipal`] to its effective permissions (contract section 15.5).
pub trait FieldPermissionResolver: Send + Sync {
    /// Resolves permissions for `principal`. Returning an empty list grants nothing; returning
    /// `Err` answers HTTP 503 so the device retries instead of receiving 403.
    fn resolve<'a>(
        &'a self,
        principal: &'a FieldPrincipal,
    ) -> BoxFuture<'a, Result<Vec<String>, FieldError>>;
}

/// Built-in static [`FieldPermissionResolver`] strategies.
#[derive(Debug, Clone)]
pub enum FieldPermissions {
    /// Grants no permissions (safe default).
    None,
    /// Grants the same permissions to every field worker.
    All(Vec<String>),
    /// Grants `personal` on `PERSONAL` devices and `shared` on `SHARED` / `UNENROLLED` / unknown.
    ByDeviceMode {
        /// Permissions on `PERSONAL` devices.
        personal: Vec<String>,
        /// Permissions on `SHARED` or `UNENROLLED` devices.
        shared: Vec<String>,
    },
    /// Grants permissions per explicit mode name (`PERSONAL`, `SHARED`, `UNENROLLED`); fails closed.
    ByDeviceModes(HashMap<String, Vec<String>>),
}

impl FieldPermissionResolver for FieldPermissions {
    fn resolve<'a>(
        &'a self,
        principal: &'a FieldPrincipal,
    ) -> BoxFuture<'a, Result<Vec<String>, FieldError>> {
        let perms = match self {
            Self::None => Vec::new(),
            Self::All(ps) => ps.clone(),
            Self::ByDeviceMode { personal, shared } => {
                if principal.device_mode == "PERSONAL" {
                    personal.clone()
                } else {
                    shared.clone()
                }
            }
            Self::ByDeviceModes(by_mode) => by_mode
                .get(&principal.device_mode)
                .cloned()
                .unwrap_or_default(),
        };
        Box::pin(async move { Ok(perms) })
    }
}

/// Stateless application DPoP nonce generator and verifier (contract section 15.4).
///
/// Format: `base64url(bucket_be_u64 || HMAC-SHA256(k, "fw-field-nonce" || bucket)[..16])`
/// where `bucket = floor(unix_secs / 300)` and `k = HKDF-SHA256(cookie_key, salt="", info="fw-field-nonce")`.
pub struct FieldNonces {
    keys: Vec<Zeroizing<[u8; 32]>>,
}

impl FieldNonces {
    /// Derives nonce keys from `cookie_keys` (in rotation order).
    #[must_use]
    pub fn from_cookie_keys(cookie_keys: &CookieKeys) -> Self {
        let mut keys = Vec::new();
        for raw in cookie_keys.ordered_raw_keys() {
            let hk = Hkdf::<Sha256>::new(None, raw);
            let mut okm = [0_u8; 32];
            #[expect(clippy::expect_used, reason = "32-byte HKDF output always succeeds")]
            hk.expand(FIELD_NONCE_INFO, &mut okm)
                .expect("valid HKDF output length");
            keys.push(Zeroizing::new(okm));
        }
        Self { keys }
    }

    /// Issues a nonce for the current 300-second bucket using the active (first) key.
    #[must_use]
    pub fn issue(&self, now: Timestamp) -> String {
        let bucket = nonce_bucket(now).to_be_bytes();
        let Some(first) = self.keys.first() else {
            return String::new();
        };
        let mac = nonce_mac(first, &bucket);
        let mut raw = [0_u8; FIELD_NONCE_LEN];
        raw[..8].copy_from_slice(&bucket);
        raw[8..].copy_from_slice(&mac);
        URL_SAFE_NO_PAD.encode(raw)
    }

    /// Reports whether `nonce` belongs to the current or previous 300-second bucket under any key.
    #[must_use]
    pub fn is_valid(&self, nonce: &str, now: Timestamp) -> bool {
        let Some(raw) = decode_strict_b64url(nonce) else {
            return false;
        };
        if raw.len() != FIELD_NONCE_LEN {
            return false;
        }
        let Ok(bucket_bytes): Result<[u8; 8], _> = raw[..8].try_into() else {
            return false;
        };
        let got = u64::from_be_bytes(bucket_bytes);
        let current = nonce_bucket(now);
        if got != current && got.saturating_add(1) != current {
            return false;
        }
        let presented_mac = &raw[8..];
        let mut matched = false;
        // Try every key to avoid leaking which rotated key matched.
        for k in &self.keys {
            let expected = nonce_mac(k, &bucket_bytes);
            if bool::from(presented_mac.ct_eq(&expected)) {
                matched = true;
            }
        }
        matched
    }
}

fn nonce_bucket(now: Timestamp) -> u64 {
    let secs = now.as_second().max(0).cast_unsigned();
    secs / NONCE_BUCKET_SECS
}

fn nonce_mac(key: &[u8; 32], bucket: &[u8; 8]) -> [u8; NONCE_MAC_BYTES] {
    #[expect(clippy::expect_used, reason = "HMAC-SHA256 accepts any key length")]
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC key");
    mac.update(FIELD_NONCE_INFO);
    mac.update(bucket);
    let out = mac.finalize().into_bytes();
    let mut truncated = [0_u8; NONCE_MAC_BYTES];
    truncated.copy_from_slice(&out[..NONCE_MAC_BYTES]);
    truncated
}

/// Replay cache for DPoP `(jkt, jti)` pairs.
pub trait FieldReplayCache: Send + Sync {
    /// Records `(jkt, jti)` for `ttl`. Returns `Ok(true)` if unseen (accepted), `Ok(false)` if replayed.
    fn remember<'a>(
        &'a self,
        jkt: &'a str,
        jti: &'a str,
        ttl: Duration,
    ) -> BoxFuture<'a, Result<bool, FieldError>>;
}

/// In-memory DPoP replay cache (single-instance / tests).
pub struct MemoryFieldReplayCache {
    clock: Arc<dyn Clock>,
    seen: Mutex<HashMap<(String, String), Timestamp>>,
}

impl MemoryFieldReplayCache {
    /// Creates an in-memory replay cache using `clock`.
    #[must_use]
    pub fn new(clock: Arc<dyn Clock>) -> Self {
        Self {
            clock,
            seen: Mutex::new(HashMap::new()),
        }
    }
}

impl FieldReplayCache for MemoryFieldReplayCache {
    fn remember<'a>(
        &'a self,
        jkt: &'a str,
        jti: &'a str,
        ttl: Duration,
    ) -> BoxFuture<'a, Result<bool, FieldError>> {
        Box::pin(async move {
            let now = self.clock.now();
            let mut map = self
                .seen
                .lock()
                .map_err(|_| FieldError::Unavailable("replay cache lock poisoned".to_owned()))?;
            if map.len() > 10_000 {
                map.retain(|_, exp| now < *exp);
            }
            let key = (jkt.to_owned(), jti.to_owned());
            if let Some(exp) = map.get(&key)
                && now < *exp
            {
                return Ok(false);
            }
            let delta =
                SignedDuration::try_from(ttl).unwrap_or_else(|_| SignedDuration::from_secs(900));
            map.insert(key, now + delta);
            Ok(true)
        })
    }
}

#[cfg(feature = "redis")]
mod rd_replay {
    use std::time::Duration;

    use seroni_core::BoxFuture;
    use seroni_redis::RedisConnection;
    use sha2::{Digest, Sha256};

    use super::{FieldError, FieldReplayCache};

    /// Redis-backed DPoP replay cache (`SET key 1 PX ttl NX`).
    pub struct RedisFieldReplayCache {
        conn: RedisConnection,
        prefix: String,
    }

    impl RedisFieldReplayCache {
        /// Creates a Redis replay cache on `conn`.
        #[must_use]
        pub fn new(conn: RedisConnection) -> Self {
            Self {
                conn,
                prefix: "fw:dpop:jti".to_owned(),
            }
        }
    }

    impl FieldReplayCache for RedisFieldReplayCache {
        fn remember<'a>(
            &'a self,
            jkt: &'a str,
            jti: &'a str,
            ttl: Duration,
        ) -> BoxFuture<'a, Result<bool, FieldError>> {
            Box::pin(async move {
                let mut hasher = Sha256::new();
                hasher.update(jkt.as_bytes());
                hasher.update(b":");
                hasher.update(jti.as_bytes());
                let key = format!("{}:{}", self.prefix, hex::encode(hasher.finalize()));
                let ms = u64::try_from(ttl.as_millis().max(1)).unwrap_or(900_000);
                let mut mgr = self.conn.manager();
                let set: Option<String> = redis::cmd("SET")
                    .arg(&key)
                    .arg("1")
                    .arg("PX")
                    .arg(ms)
                    .arg("NX")
                    .query_async(&mut mgr)
                    .await
                    .map_err(|e| FieldError::Unavailable(e.to_string()))?;
                Ok(set.is_some())
            })
        }
    }
}

#[cfg(feature = "redis")]
pub use rd_replay::RedisFieldReplayCache;

/// Closed set of outcomes from [`FieldTokens::verify`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FieldResult {
    /// Both access token and DPoP proof are valid.
    Valid(Box<FieldPrincipal>),
    /// Credential refused with contract reason (`malformed`, `alg`, `crit`, `kid`, `unknown_kid`,
    /// `signature`, `wrong_typ`, `iss`, `wrong_aud`, `expired`, `not_yet_valid`, `iat`,
    /// `wrong_token_use`, `sub`, `claims`, `pcr`, `missing_proof`, `invalid_proof`, `jkt_mismatch`,
    /// `htm_mismatch`, `htu_mismatch`, `ath_mismatch`, `stale_proof`, `replayed`).
    Invalid(&'static str),
    /// Proof lacks a valid application nonce (answer 401 `use_dpop_nonce` + `DPoP-Nonce`).
    NonceRequired,
    /// Platform keys or replay cache unavailable (answer 503).
    Unavailable(String),
}

/// Verifier for FlowCatalyst field access tokens + RFC 9449 DPoP proofs (section 15).
pub struct FieldTokens {
    platform: Arc<PlatformJwks>,
    clock: Arc<dyn Clock>,
    app_code: String,
    base_url: String,
    nonces: Option<FieldNonces>,
    replay: Arc<dyn FieldReplayCache>,
    skip_nonce: bool,
    proof_window: SignedDuration,
}

impl FieldTokens {
    /// Creates a production field token verifier.
    #[must_use]
    pub fn new(
        platform: Arc<PlatformJwks>,
        clock: Arc<dyn Clock>,
        app_code: impl Into<String>,
        base_url: impl Into<String>,
        nonces: FieldNonces,
        replay: Arc<dyn FieldReplayCache>,
    ) -> Self {
        Self {
            platform,
            clock,
            app_code: app_code.into(),
            base_url: base_url.into().trim_end_matches('/').to_owned(),
            nonces: Some(nonces),
            replay,
            skip_nonce: false,
            proof_window: SignedDuration::from_secs(DEFAULT_PROOF_WINDOW_SECS),
        }
    }

    /// Creates a verifier configured for conformance vectors (nonce check off, custom proof window).
    #[must_use]
    pub fn for_conformance(
        platform: Arc<PlatformJwks>,
        clock: Arc<dyn Clock>,
        app_code: impl Into<String>,
        base_url: impl Into<String>,
        replay: Arc<dyn FieldReplayCache>,
        proof_window: Duration,
    ) -> Self {
        let delta = SignedDuration::try_from(proof_window)
            .unwrap_or_else(|_| SignedDuration::from_secs(DEFAULT_PROOF_WINDOW_SECS));
        Self {
            platform,
            clock,
            app_code: app_code.into(),
            base_url: base_url.into().trim_end_matches('/').to_owned(),
            nonces: None,
            replay,
            skip_nonce: true,
            proof_window: delta,
        }
    }

    /// Returns a fresh application `DPoP-Nonce` header value.
    #[must_use]
    pub fn nonce(&self) -> String {
        self.nonces
            .as_ref()
            .map_or_else(String::new, |n| n.issue(self.clock.now()))
    }

    /// Verifies credentials for a request targeting `base_url + escaped_path`.
    pub async fn verify(
        &self,
        token: &str,
        proof: &str,
        method: &str,
        escaped_path: &str,
    ) -> FieldResult {
        let htu = format!("{}{escaped_path}", self.base_url);
        self.verify_with_htu(token, proof, method, &htu).await
    }

    /// Verifies credentials against an explicit `htu` URL (without query or fragment).
    pub async fn verify_with_htu(
        &self,
        token: &str,
        proof: &str,
        method: &str,
        htu: &str,
    ) -> FieldResult {
        let checked = match verify_jwt(token, &self.platform).await {
            Ok(c) => c,
            Err(_) => {
                return FieldResult::Unavailable("the platform's keys cannot be read".to_owned());
            }
        };
        let (header, claims) = match checked {
            CheckedJwt::Valid { header, claims } => (header, claims),
            CheckedJwt::Invalid(reason) => return FieldResult::Invalid(reason),
        };
        let now = self.clock.now();
        let typ = header.get("typ").and_then(Value::as_str);
        if typ != Some(FIELD_TOKEN_TYPE) && typ != Some(LEGACY_FIELD_TOKEN_TYPE) {
            return FieldResult::Invalid("wrong_typ");
        }
        let (principal, jkt) = match self.check_claims(&claims, now) {
            Ok(ok) => ok,
            Err(reason) => return FieldResult::Invalid(reason),
        };
        self.check_proof(principal, &jkt, token, proof, method, htu, now)
            .await
    }

    fn check_claims(
        &self,
        claims: &Map<String, Value>,
        now: Timestamp,
    ) -> Result<(FieldPrincipal, String), &'static str> {
        if claim_str(claims, "iss") != self.platform.issuer() {
            return Err("iss");
        }
        if claims.get("aud").and_then(Value::as_str) != Some(self.app_code.as_str()) {
            return Err("wrong_aud");
        }
        if let Some(reason) = check_times_strict(claims, now) {
            return Err(reason);
        }
        if claim_str(claims, "token_use") != "field" {
            return Err("wrong_token_use");
        }
        let sub = claim_str(claims, "sub");
        if !sub.starts_with(FIELD_SUB_PREFIX) || sub.len() == FIELD_SUB_PREFIX.len() {
            return Err("sub");
        }
        let jkt = claims
            .get("cnf")
            .and_then(Value::as_object)
            .and_then(|c| c.get("jkt"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let client_id = claim_str(claims, "client_id").to_owned();
        let client_identifier = claim_str(claims, "client_identifier").to_owned();
        let session_id = claim_str(claims, "sid").to_owned();
        if client_id.is_empty()
            || client_identifier.is_empty()
            || session_id.is_empty()
            || jkt.is_empty()
            || ClientId::try_from(client_identifier.as_str()).is_err()
        {
            return Err("claims");
        }
        if claims.get("pcr").and_then(Value::as_bool) == Some(true) {
            return Err("pcr");
        }
        let actor = claims
            .get("act")
            .and_then(Value::as_object)
            .and_then(|act| {
                let id = claim_str(act, "sub");
                if id.is_empty() {
                    None
                } else {
                    Some(FieldActor {
                        id: id.to_owned(),
                        actor_type: claim_str(act, "typ").to_owned(),
                        name: claim_str(act, "name").to_owned(),
                    })
                }
            });
        let test = claims.get("test").and_then(Value::as_bool).unwrap_or(false);
        let exp = claims.get("exp").and_then(Value::as_f64).unwrap_or(0.0);
        let auth_time = claims
            .get("auth_time")
            .and_then(Value::as_f64)
            .map(seconds_to_datetime);
        let principal = FieldPrincipal {
            worker_id: sub.to_owned(),
            worker_code: claim_str(claims, "worker_code").to_owned(),
            name: claim_str(claims, "name").to_owned(),
            client_id,
            client_identifier,
            app_code: self.app_code.clone(),
            device_id: claim_str(claims, "device_id").to_owned(),
            device_mode: claim_str(claims, "device_mode").to_owned(),
            amr: claim_strings(claims.get("amr")),
            auth_time,
            session_id,
            expires_at: seconds_to_datetime(exp),
            actor,
            test,
            linked_principal_id: claim_str(claims, "linked_principal_id").to_owned(),
            key_thumbprint: jkt.clone(),
        };
        Ok((principal, jkt))
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "internal proof verification step"
    )]
    async fn check_proof(
        &self,
        principal: FieldPrincipal,
        jkt: &str,
        token: &str,
        proof: &str,
        method: &str,
        htu: &str,
        now: Timestamp,
    ) -> FieldResult {
        if proof.trim().is_empty() {
            return FieldResult::Invalid("missing_proof");
        }
        let Some(pr) = parse_proof(proof) else {
            return FieldResult::Invalid("invalid_proof");
        };
        if !constant_time_eq(&pr.jkt, jkt) {
            return FieldResult::Invalid("jkt_mismatch");
        }
        if pr.htm != method {
            return FieldResult::Invalid("htm_mismatch");
        }
        if pr.htu != htu {
            return FieldResult::Invalid("htu_mismatch");
        }
        let ath_expected = URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes()));
        if !constant_time_eq(&pr.ath, &ath_expected) {
            return FieldResult::Invalid("ath_mismatch");
        }
        let diff = now.duration_since(pr.iat);
        if diff > self.proof_window || diff < -self.proof_window {
            return FieldResult::Invalid("stale_proof");
        }
        if !self.skip_nonce {
            let valid = self
                .nonces
                .as_ref()
                .is_some_and(|n| n.is_valid(&pr.nonce, now));
            if !valid {
                return FieldResult::NonceRequired;
            }
        }
        match self
            .replay
            .remember(&pr.jkt, &pr.jti, FIELD_REPLAY_WINDOW)
            .await
        {
            Ok(true) => FieldResult::Valid(Box::new(principal)),
            Ok(false) => FieldResult::Invalid("replayed"),
            Err(_) => FieldResult::Unavailable("the replay cache cannot be asked".to_owned()),
        }
    }
}

struct ParsedProof {
    jkt: String,
    htm: String,
    htu: String,
    ath: String,
    nonce: String,
    jti: String,
    iat: Timestamp,
}

fn parse_proof(compact: &str) -> Option<ParsedProof> {
    let trimmed = compact.trim();
    if trimmed.len() > MAX_TOKEN_LENGTH {
        return None;
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    let header = decode_json_object(parts[0])?;
    if header.get("typ").and_then(Value::as_str) != Some("dpop+jwt")
        || header.get("alg").and_then(Value::as_str) != Some("ES256")
        || header.contains_key("crit")
    {
        return None;
    }
    let (pub_sec1, jkt) = parse_p256_jwk(header.get("jwk")?.as_object()?)?;
    let sig = decode_strict_b64url(parts[2])?;
    if sig.len() != 64 {
        return None;
    }
    let signing_input = format!("{}.{}", parts[0], parts[1]);
    let verifier = UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &pub_sec1);
    verifier.verify(signing_input.as_bytes(), &sig).ok()?;

    let claims = decode_json_object(parts[1])?;
    let iat = claims.get("iat").and_then(Value::as_f64)?;
    let jti = claims.get("jti").and_then(Value::as_str)?;
    if jti.is_empty() || jti.len() > MAX_JTI_LENGTH {
        return None;
    }
    Some(ParsedProof {
        jkt,
        htm: claim_str(&claims, "htm").to_owned(),
        htu: claim_str(&claims, "htu").to_owned(),
        ath: claim_str(&claims, "ath").to_owned(),
        nonce: claim_str(&claims, "nonce").to_owned(),
        jti: jti.to_owned(),
        iat: seconds_to_datetime(iat),
    })
}

/// Computes the RFC 7638 JWK thumbprint for a P-256 `(x, y)` public key (32 bytes each).
#[must_use]
pub fn p256_jwk_thumbprint(x: &[u8; 32], y: &[u8; 32]) -> String {
    let canonical = format!(
        r#"{{"crv":"P-256","kty":"EC","x":"{}","y":"{}"}}"#,
        URL_SAFE_NO_PAD.encode(x),
        URL_SAFE_NO_PAD.encode(y)
    );
    URL_SAFE_NO_PAD.encode(Sha256::digest(canonical.as_bytes()))
}

fn parse_p256_jwk(jwk: &Map<String, Value>) -> Option<([u8; 65], String)> {
    if jwk.get("kty").and_then(Value::as_str) != Some("EC")
        || jwk.get("crv").and_then(Value::as_str) != Some("P-256")
        || jwk.contains_key("d")
    {
        return None;
    }
    let x = decode_strict_b64url(jwk.get("x")?.as_str()?)?;
    let y = decode_strict_b64url(jwk.get("y")?.as_str()?)?;
    let x_arr: [u8; 32] = x.as_slice().try_into().ok()?;
    let y_arr: [u8; 32] = y.as_slice().try_into().ok()?;
    let mut sec1 = [0_u8; 65];
    sec1[0] = 0x04;
    sec1[1..33].copy_from_slice(&x_arr);
    sec1[33..65].copy_from_slice(&y_arr);
    let jkt = p256_jwk_thumbprint(&x_arr, &y_arr);
    Some((sec1, jkt))
}
