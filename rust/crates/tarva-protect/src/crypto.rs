//! Cryptographic primitives for version 1 data protection (`docs/contracts/data-protection.md` §§4, 6).
//!
//! Uses `ring` exclusively for HKDF-SHA256, AES-256-GCM, HMAC-SHA256, and CSPRNG.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use ring::hkdf::{HKDF_SHA256, KeyType, Salt};
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use zeroize::Zeroizing;

use crate::ring::{KEY_LENGTH, RingKey, decode_b64url_strict, valid_kid};

/// Format prefix opening associated data and HKDF info strings.
pub(crate) const FORMAT_NAME: &str = "tarva-protect/v1";

/// Prefix opening a sealed text: `fwp1.<kid>.<data>`.
pub(crate) const SEALED_PREFIX: &str = "fwp1";

/// AES-256-GCM nonce length in bytes (96 bits).
pub(crate) const NONCE_SIZE: usize = 12;

/// AES-256-GCM authentication tag length in bytes (128 bits).
pub(crate) const TAG_SIZE: usize = 16;

struct DerivedKeyLen;

impl KeyType for DerivedKeyLen {
    fn len(&self) -> usize {
        KEY_LENGTH
    }
}

/// Derives a 32-byte key for `purpose` (`"seal"` or `"index"`) and field `label` via HKDF-SHA-256
/// with no salt and info `tarva-protect/v1/<purpose>/<label>`.
pub(crate) fn derive_key(
    ring_key: &[u8; KEY_LENGTH],
    purpose: &str,
    label: &str,
) -> Result<Zeroizing<[u8; KEY_LENGTH]>, &'static str> {
    let salt = Salt::new(HKDF_SHA256, &[]);
    let prk = salt.extract(ring_key);
    let info_text = format!("{FORMAT_NAME}/{purpose}/{label}");
    let info = [info_text.as_bytes()];
    let okm = prk
        .expand(&info, DerivedKeyLen)
        .map_err(|_| "HKDF expand failed")?;
    let mut out = Zeroizing::new([0u8; KEY_LENGTH]);
    okm.fill(out.as_mut()).map_err(|_| "HKDF fill failed")?;
    Ok(out)
}

/// Builds the associated data bound into every sealed text:
/// `tarva-protect/v1\0<client>\0<label>\0`.
pub(crate) fn associated_data(client: &str, label: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(FORMAT_NAME.len() + client.len() + label.len() + 3);
    for part in [FORMAT_NAME, client, label] {
        out.extend_from_slice(part.as_bytes());
        out.push(0);
    }
    out
}

fn aead_key(k: &RingKey, label: &str) -> Result<LessSafeKey, &'static str> {
    let derived = derive_key(&k.key, "seal", label)?;
    let unbound = UnboundKey::new(&AES_256_GCM, derived.as_ref())
        .map_err(|_| "AES-256-GCM key init failed")?;
    Ok(LessSafeKey::new(unbound))
}

/// Seals `plaintext` for `(client, label)` under `k` with `nonce` and formats
/// `fwp1.<kid>.<base64url(nonce || ciphertext || tag)>`.
pub(crate) fn seal_text(
    k: &RingKey,
    client: &str,
    label: &str,
    nonce: [u8; NONCE_SIZE],
    plaintext: &[u8],
) -> Result<String, &'static str> {
    let key = aead_key(k, label)?;
    let aad = associated_data(client, label);
    let mut in_out = Vec::with_capacity(plaintext.len() + TAG_SIZE);
    in_out.extend_from_slice(plaintext);
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce),
        Aad::from(aad.as_slice()),
        &mut in_out,
    )
    .map_err(|_| "AES-256-GCM seal failed")?;

    let mut data = Vec::with_capacity(NONCE_SIZE + in_out.len());
    data.extend_from_slice(&nonce);
    data.extend_from_slice(&in_out);
    Ok(format!(
        "{SEALED_PREFIX}.{}.{}",
        k.kid,
        URL_SAFE_NO_PAD.encode(&data)
    ))
}

/// Parses `fwp1.<kid>.<canonical base64url of at least 28 bytes>` into `(kid, data)`.
pub(crate) fn parse_sealed(text: &str) -> Option<(&str, Vec<u8>)> {
    let mut parts = text.split('.');
    let prefix = parts.next()?;
    let kid = parts.next()?;
    let encoded = parts.next()?;
    if parts.next().is_some() || prefix != SEALED_PREFIX || !valid_kid(kid) {
        return None;
    }
    let data = decode_b64url_strict(encoded)?;
    if data.len() < NONCE_SIZE + TAG_SIZE {
        return None;
    }
    Some((kid, data))
}

/// Opens `data` (`nonce || ciphertext || tag`) for `(client, label)` under `k`.
/// Returns `None` if authentication fails.
pub(crate) fn open_data(
    k: &RingKey,
    client: &str,
    label: &str,
    data: &[u8],
) -> Option<Zeroizing<Vec<u8>>> {
    if data.len() < NONCE_SIZE + TAG_SIZE {
        return None;
    }
    let nonce_bytes: [u8; NONCE_SIZE] = data[..NONCE_SIZE].try_into().ok()?;
    let key = aead_key(k, label).ok()?;
    let aad = associated_data(client, label);
    let mut buf = Zeroizing::new(data[NONCE_SIZE..].to_vec());
    let plain_len = key
        .open_in_place(
            Nonce::assume_unique_for_key(nonce_bytes),
            Aad::from(aad.as_slice()),
            buf.as_mut_slice(),
        )
        .ok()?
        .len();
    buf.truncate(plain_len);
    Some(buf)
}

/// Computes the blind equality index `<kid>.<base64url(HMAC-SHA-256(index_key, normalised))>`.
pub(crate) fn index_text(
    k: &RingKey,
    label: &str,
    normalised: &str,
) -> Result<String, &'static str> {
    let derived = derive_key(&k.key, "index", label)?;
    let mac_key = hmac::Key::new(hmac::HMAC_SHA256, derived.as_ref());
    let tag = hmac::sign(&mac_key, normalised.as_bytes());
    Ok(format!(
        "{}.{}",
        k.kid,
        URL_SAFE_NO_PAD.encode(tag.as_ref())
    ))
}

/// Generates a fresh 32-byte key with a random 12-hex-character key id.
pub(crate) fn generate_ring_key() -> Result<RingKey, &'static str> {
    let rng = SystemRandom::new();
    let mut kid_bytes = [0u8; 6];
    rng.fill(&mut kid_bytes)
        .map_err(|_| "system RNG failed while generating key id")?;
    let mut key_bytes = Zeroizing::new([0u8; KEY_LENGTH]);
    rng.fill(key_bytes.as_mut())
        .map_err(|_| "system RNG failed while generating key")?;
    Ok(RingKey {
        kid: hex::encode(kid_bytes),
        key: key_bytes,
    })
}

/// Generates a fresh random 96-bit AES-GCM nonce.
pub(crate) fn generate_nonce() -> Result<[u8; NONCE_SIZE], &'static str> {
    let rng = SystemRandom::new();
    let mut nonce = [0u8; NONCE_SIZE];
    rng.fill(&mut nonce)
        .map_err(|_| "system RNG failed while generating nonce")?;
    Ok(nonce)
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use jiff::Timestamp;
    use tarva_core::metrics::Metrics;
    use tarva_core::{AppBuilder, AppName, Boot, ClientId, Context, FixedClock};
    use tarva_locks::MemoryLockStore;
    use tarva_secrets::{MemorySecretStore, MemoryStoreFactory, SecretsModule, SecretsResolver};

    use super::*;
    use crate::{DEFAULT_KEY_NAME, KeyRing, ProtectError, ProtectedField, Protector};

    #[tokio::test]
    async fn non_utf8_plaintext_opens_as_malformed() {
        let ring_text = "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
        let ring = KeyRing::parse(ring_text).unwrap();
        let key = ring.current().unwrap();
        let bad_utf8: &[u8] = &[0xff, 0xfe, 0x80];
        let sealed = seal_text(key, "acme", "customer.name", [1u8; NONCE_SIZE], bad_utf8).unwrap();

        let store = Arc::new(MemorySecretStore::new());
        let acme = ClientId::new("acme").unwrap();
        store.set(&acme, DEFAULT_KEY_NAME, ring_text);

        let mut app = AppBuilder::new(AppName::of("utf8-test"));
        let _sec = app.module(SecretsModule);
        let resolver_slot: Arc<Mutex<Option<SecretsResolver>>> = Arc::new(Mutex::new(None));
        let slot_clone = Arc::clone(&resolver_slot);
        let store_clone = Arc::clone(&store);
        app.configure()
            .await
            .unwrap()
            .build(async move |boot: &mut Boot| {
                let r = SecretsResolver::builder()
                    .store("mem", MemoryStoreFactory::new(store_clone))
                    .build(boot)?;
                *slot_clone.lock().unwrap() = Some(r);
                Ok(())
            })
            .await
            .unwrap();
        let resolver = resolver_slot.lock().unwrap().take().unwrap();

        let field = ProtectedField::new("customer.name");
        let clock = Arc::new(FixedClock::at(
            "2026-12-03T10:15:30Z".parse::<Timestamp>().unwrap(),
        ));
        let protector = Protector::builder(resolver)
            .field(field.clone())
            .memory_lock(Arc::new(MemoryLockStore::new()))
            .build_standalone(clock, &Metrics::noop())
            .unwrap();

        let err = protector
            .open(&Context::new(acme), &field, &sealed)
            .await
            .unwrap_err();
        assert!(matches!(err, ProtectError::Malformed { .. }), "{err:?}");
    }
}
