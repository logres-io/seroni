//! Test helpers for authentication: [`TestFieldDevice`] (P-256 ES256 DPoP signer).

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use jiff::Timestamp;
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::cookie_keys::random_token;
use crate::field::p256_jwk_thumbprint;

/// Ephemeral P-256 device keypair for signing RFC 9449 DPoP proofs in tests.
pub struct TestFieldDevice {
    key_pair: EcdsaKeyPair,
    x: [u8; 32],
    y: [u8; 32],
    jkt: String,
    rng: SystemRandom,
}

impl TestFieldDevice {
    /// Generates a fresh random P-256 device keypair.
    ///
    /// # Errors
    ///
    /// Returns an error if key generation fails.
    pub fn generate() -> Result<Self, String> {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
            .map_err(|_| "failed to generate P-256 keypair".to_owned())?;
        let key_pair =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
                .map_err(|_| "failed to parse generated P-256 keypair".to_owned())?;
        let pub_bytes = key_pair.public_key().as_ref();
        if pub_bytes.len() != 65 || pub_bytes[0] != 0x04 {
            return Err("unexpected P-256 public key encoding".to_owned());
        }
        let x: [u8; 32] = pub_bytes[1..33]
            .try_into()
            .map_err(|_| "invalid x coordinate".to_owned())?;
        let y: [u8; 32] = pub_bytes[33..65]
            .try_into()
            .map_err(|_| "invalid y coordinate".to_owned())?;
        let jkt = p256_jwk_thumbprint(&x, &y);
        Ok(Self {
            key_pair,
            x,
            y,
            jkt,
            rng,
        })
    }

    /// Returns the RFC 7638 JWK thumbprint (`cnf.jkt`).
    #[must_use]
    pub fn thumbprint(&self) -> &str {
        &self.jkt
    }

    /// Returns the public JWK JSON object.
    #[must_use]
    pub fn public_jwk(&self) -> Value {
        json!({
            "kty": "EC",
            "crv": "P-256",
            "x": URL_SAFE_NO_PAD.encode(self.x),
            "y": URL_SAFE_NO_PAD.encode(self.y),
        })
    }

    /// Signs a DPoP proof (`typ: dpop+jwt`, `alg: ES256`) bound to `access_token`, `method`, `htu`,
    /// optional `nonce`, and timestamp `iat`.
    ///
    /// # Errors
    ///
    /// Returns an error if signing fails.
    pub fn sign_proof(
        &self,
        access_token: &str,
        method: &str,
        htu: &str,
        nonce: Option<&str>,
        iat: Timestamp,
    ) -> Result<String, String> {
        let header = json!({
            "typ": "dpop+jwt",
            "alg": "ES256",
            "jwk": self.public_jwk(),
        });
        let ath = URL_SAFE_NO_PAD.encode(Sha256::digest(access_token.as_bytes()));
        let mut claims = json!({
            "jti": random_token(16),
            "htm": method,
            "htu": htu,
            "ath": ath,
            "iat": iat.as_second(),
        });
        if let Some(n) = nonce
            && let Some(obj) = claims.as_object_mut()
        {
            obj.insert("nonce".to_owned(), Value::String(n.to_owned()));
        }
        let h_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).map_err(|e| e.to_string())?);
        let c_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).map_err(|e| e.to_string())?);
        let signing_input = format!("{h_b64}.{c_b64}");
        let sig = self
            .key_pair
            .sign(&self.rng, signing_input.as_bytes())
            .map_err(|_| "ES256 signing failed".to_owned())?;
        Ok(format!(
            "{signing_input}.{}",
            URL_SAFE_NO_PAD.encode(sig.as_ref())
        ))
    }
}
