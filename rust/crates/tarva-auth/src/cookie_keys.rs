//! AES-256-GCM cookie sealing keys (`auth.cookie-keys`, sessions-and-login contract section 6.5).

use std::collections::HashMap;
use std::fmt;
use std::sync::OnceLock;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::RngCore;
use regex::Regex;
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use thiserror::Error;
use zeroize::Zeroizing;

use crate::store::RecordKind;

const IV_BYTES: usize = 12;
const TAG_BYTES: usize = 16;

fn kid_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[A-Za-z0-9_-]{1,16}$").expect("valid regex")
    })
}

/// Errors parsing or using [`CookieKeys`]. Never contains raw key material.
#[derive(Debug, Error)]
pub enum CookieKeyError {
    /// Malformed key list or entry.
    #[error("{0}")]
    Invalid(String),
    /// Cryptographic failure while sealing.
    #[error("{0}")]
    Crypto(String),
}

/// Rotating AES-256-GCM cookie sealing keys (`v1.<kid>.<base64url(iv || ct || tag)>`).
///
/// The first configured key seals; any configured key opens so keys can rotate without signing
/// users out. Additional authenticated data binds the [`RecordKind`] (`"fw:session"` or `"fw:login"`).
#[derive(Clone)]
pub struct CookieKeys {
    order: Vec<String>,
    raw: HashMap<String, Zeroizing<[u8; 32]>>,
}

impl fmt::Debug for CookieKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "CookieKeys({:?})", self.order)
    }
}

impl CookieKeys {
    /// Parses `auth.cookie-keys` (`"<kid>:<base64url of 32 bytes>[,<kid>:<key>...]"`).
    ///
    /// # Errors
    ///
    /// Returns [`CookieKeyError::Invalid`] when empty, malformed, not 32 bytes, or duplicate `kid`.
    pub fn parse(value: &str) -> Result<Self, CookieKeyError> {
        let mut order = Vec::new();
        let mut raw = HashMap::new();
        for (i, entry) in value.split(',').enumerate() {
            let pos = i + 1;
            let trimmed = entry.trim();
            let Some((kid, key_b64)) = trimmed.split_once(':') else {
                return Err(CookieKeyError::Invalid(format!(
                    "auth.cookie-keys entry {pos} is not <kid>:<key>"
                )));
            };
            if !kid_regex().is_match(kid) {
                return Err(CookieKeyError::Invalid(format!(
                    "auth.cookie-keys entry {pos}: the kid must match [A-Za-z0-9_-]{{1,16}}"
                )));
            }
            let stripped = key_b64.trim().trim_end_matches('=');
            let bytes = URL_SAFE_NO_PAD.decode(stripped).map_err(|_| {
                CookieKeyError::Invalid(format!("auth.cookie-keys key '{kid}' is not base64url"))
            })?;
            let key_arr: [u8; 32] = bytes.as_slice().try_into().map_err(|_| {
                CookieKeyError::Invalid(format!(
                    "auth.cookie-keys key '{kid}' must be 32 bytes, not {}",
                    bytes.len()
                ))
            })?;
            if raw.contains_key(kid) {
                return Err(CookieKeyError::Invalid(format!(
                    "auth.cookie-keys lists the kid '{kid}' twice"
                )));
            }
            raw.insert(kid.to_owned(), Zeroizing::new(key_arr));
            order.push(kid.to_owned());
        }
        if order.is_empty() {
            return Err(CookieKeyError::Invalid(
                "auth.cookie-keys must list at least one key".to_owned(),
            ));
        }
        Ok(Self { order, raw })
    }

    /// Generates a new random cookie key entry (`"<kid>:<base64url(32 random bytes)>"`).
    ///
    /// # Errors
    ///
    /// Returns [`CookieKeyError::Invalid`] when `kid` does not match `[A-Za-z0-9_-]{1,16}`.
    pub fn generate(kid: &str) -> Result<String, CookieKeyError> {
        if !kid_regex().is_match(kid) {
            return Err(CookieKeyError::Invalid(
                "the kid must match [A-Za-z0-9_-]{1,16}".to_owned(),
            ));
        }
        let mut buf = [0_u8; 32];
        rand::rng().fill_bytes(&mut buf);
        Ok(format!("{kid}:{}", URL_SAFE_NO_PAD.encode(buf)))
    }

    /// Returns the configured key ids in priority order (sealing key first).
    #[must_use]
    pub fn kids(&self) -> &[String] {
        &self.order
    }

    /// Returns the raw 32-byte keys in priority order (for HKDF nonce derivation).
    pub(crate) fn ordered_raw_keys(&self) -> Vec<&[u8; 32]> {
        self.order
            .iter()
            .filter_map(|kid| self.raw.get(kid).map(|z| &**z))
            .collect()
    }

    /// Encrypts `plaintext` with the current (first) key, binding `kind` in AAD.
    ///
    /// # Errors
    ///
    /// Returns [`CookieKeyError::Crypto`] on AEAD failure.
    pub fn seal(&self, kind: RecordKind, plaintext: &[u8]) -> Result<String, CookieKeyError> {
        let current = self
            .order
            .first()
            .ok_or_else(|| CookieKeyError::Crypto("no sealing key".to_owned()))?;
        let raw_key = self
            .raw
            .get(current)
            .ok_or_else(|| CookieKeyError::Crypto("no sealing key".to_owned()))?;
        let unbound = UnboundKey::new(&AES_256_GCM, raw_key.as_ref())
            .map_err(|_| CookieKeyError::Crypto("cannot initialize AES-256-GCM key".to_owned()))?;
        let key = LessSafeKey::new(unbound);

        let mut iv = [0_u8; IV_BYTES];
        rand::rng().fill_bytes(&mut iv);
        let nonce = Nonce::assume_unique_for_key(iv);

        let mut buf = plaintext.to_vec();
        key.seal_in_place_append_tag(nonce, Aad::from(kind.aad()), &mut buf)
            .map_err(|_| CookieKeyError::Crypto("cookie seal failed".to_owned()))?;

        let mut out = Vec::with_capacity(IV_BYTES + buf.len());
        out.extend_from_slice(&iv);
        out.extend_from_slice(&buf);
        Ok(format!("v1.{current}.{}", URL_SAFE_NO_PAD.encode(out)))
    }

    /// Decrypts a sealed cookie value for `kind`. Returns `None` on any format, key, AAD, or auth error.
    #[must_use]
    pub fn open(&self, kind: RecordKind, value: &str) -> Option<Vec<u8>> {
        let mut parts = value.split('.');
        let ver = parts.next()?;
        let kid = parts.next()?;
        let payload = parts.next()?;
        if ver != "v1" || parts.next().is_some() {
            return None;
        }
        let raw_key = self.raw.get(kid)?;
        let mut decoded = decode_strict_b64url(payload)?;
        if decoded.len() < IV_BYTES + TAG_BYTES {
            return None;
        }
        let iv: [u8; IV_BYTES] = decoded[..IV_BYTES].try_into().ok()?;
        let unbound = UnboundKey::new(&AES_256_GCM, raw_key.as_ref()).ok()?;
        let key = LessSafeKey::new(unbound);
        let nonce = Nonce::assume_unique_for_key(iv);
        let plaintext = key
            .open_in_place(nonce, Aad::from(kind.aad()), &mut decoded[IV_BYTES..])
            .ok()?;
        Some(plaintext.to_vec())
    }
}

/// Strictly decodes unpadded base64url (rejecting `=` and whitespace).
pub(crate) fn decode_strict_b64url(s: &str) -> Option<Vec<u8>> {
    if !s
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    URL_SAFE_NO_PAD.decode(s).ok()
}

/// Generates `n` cryptographically random bytes encoded as unpadded base64url.
#[must_use]
pub fn random_token(n: usize) -> String {
    let mut buf = vec![0_u8; n];
    rand::rng().fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(&buf)
}
