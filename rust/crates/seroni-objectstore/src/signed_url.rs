//! Application-route signed URLs for the `memory` and `folder` drivers (object-stores contract
//! section 13).

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use jiff::{SignedDuration, Timestamp};
use seroni_core::Clock;
use sha2::Sha256;
use subtle::ConstantTimeEq;
use url::{Url, form_urlencoded};
use zeroize::Zeroize;

use crate::capabilities::{
    DEFAULT_URL_EXPIRY, MAX_PARTS, PartUrlOptions, ReadUrlOptions, SignedUrl, Upload,
    WriteUrlOptions, check_upload,
};
use crate::key::{check_download_name, check_key};
use crate::store::{ObjectStore, ObjectStoreError, check_content_type, content_type_or_default};

/// First field of the string to sign (contract section 13.2).
pub(crate) const SIGNED_FORMAT: &str = "fw-object-url-v1";

/// Default base path of the signed routes (`object-stores.signed-urls.path`).
pub const DEFAULT_SIGNED_PATH: &str = "/object-stores";

/// Key id used when a process generates an ephemeral signing key in `local` or `test`.
pub(crate) const PROCESS_KID: &str = "process";

const SIGNED_PARAMS: [&str; 10] = [
    "v", "key", "exp", "ct", "len", "dl", "upload", "part", "kid", "sig",
];

type HmacSha256 = Hmac<Sha256>;

/// Why a signed HTTP request was refused (contract section 13.3).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SignedUrlError {
    /// Not a valid signed URL of this application. Callers serving HTTP must map this to
    /// `403 SIGNED_URL_INVALID` without exposing the internal reason.
    #[error("not a valid signed URL: {0}")]
    Invalid(String),
    /// A URL signed by this application whose expiry has passed. Callers serving HTTP map this to
    /// `403 SIGNED_URL_EXPIRED`.
    #[error("the signed URL has expired (at {expired_at})")]
    Expired {
        /// The instant at which the URL expired.
        expired_at: Timestamp,
    },
}

/// What a verified signed URL authorizes (contract section 13.3).
pub struct SignedRequest {
    /// The target store.
    pub store: Arc<dyn ObjectStore>,
    /// Normalized method (`"GET"` or `"PUT"`). `HEAD` is verified as `"GET"`.
    pub method: String,
    /// The object key.
    pub key: String,
    /// Exact required content type for a whole-value `PUT`; empty for reads and parts.
    pub content_type: String,
    /// Exact required body byte length for a `PUT`; `0` for reads.
    pub size: u64,
    /// Optional download filename for reads (`Content-Disposition`).
    pub download_as: Option<String>,
    /// The multipart upload when [`Self::is_part`] is `true`.
    pub upload: Option<Upload>,
    /// The part number when [`Self::is_part`] is `true`.
    pub part: Option<u32>,
    /// Whether this request writes one part of a multipart upload.
    pub is_part: bool,
}

impl fmt::Debug for SignedRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SignedRequest")
            .field("store", &self.store.name())
            .field("method", &self.method)
            .field("key", &self.key)
            .field("content_type", &self.content_type)
            .field("size", &self.size)
            .field("download_as", &self.download_as)
            .field("upload", &self.upload)
            .field("part", &self.part)
            .field("is_part", &self.is_part)
            .finish()
    }
}

/// One parsed signing key from `object-stores.signed-urls.key`.
#[derive(Clone)]
pub(crate) struct SigningKey {
    pub(crate) kid: String,
    pub(crate) secret: Vec<u8>,
}

impl Drop for SigningKey {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

impl fmt::Debug for SigningKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SigningKey")
            .field("kid", &self.kid)
            .field("secret", &"[redacted]")
            .finish()
    }
}

/// Validates a signing key id: `[A-Za-z0-9._-]{1,64}`.
pub(crate) fn valid_kid(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Parses `<kid>:<base64url of 32 to 64 bytes>`, comma-separated, at most two keys.
/// Errors never contain key material.
pub(crate) fn parse_signing_keys(text: &str) -> Result<Vec<SigningKey>, String> {
    let mut out: Vec<SigningKey> = Vec::new();
    for entry in text.split(',') {
        let trimmed = entry.trim();
        let Some((kid, material)) = trimmed.split_once(':') else {
            return Err("each key is <kid>:<base64url of 32 to 64 random bytes>, the kid [A-Za-z0-9._-]{1,64}".to_owned());
        };
        if !valid_kid(kid) {
            return Err("each key is <kid>:<base64url of 32 to 64 random bytes>, the kid [A-Za-z0-9._-]{1,64}".to_owned());
        }
        let unpadded = material.trim_end_matches('=');
        let Ok(raw) = URL_SAFE_NO_PAD.decode(unpadded) else {
            return Err(format!(
                "key '{kid}' is not the base64url of 32 to 64 bytes"
            ));
        };
        if !(32..=64).contains(&raw.len()) {
            return Err(format!(
                "key '{kid}' is not the base64url of 32 to 64 bytes"
            ));
        }
        if out.iter().any(|k| k.kid == kid) {
            return Err(format!("the kid '{kid}' is given twice"));
        }
        out.push(SigningKey {
            kid: kid.to_owned(),
            secret: raw,
        });
    }
    if out.len() > 2 {
        return Err("at most two keys: the current one and the previous one".to_owned());
    }
    Ok(out)
}

/// Generates a random 32-byte signing key with `kid = "process"`.
pub(crate) fn random_signing_key() -> SigningKey {
    let secret: [u8; 32] = rand::random();
    SigningKey {
        kid: PROCESS_KID.to_owned(),
        secret: secret.to_vec(),
    }
}

/// Validates `object-stores.signed-urls.path`: starts with `/`, does not end with `/`, literal
/// segments `[A-Za-z0-9][A-Za-z0-9._-]*`.
pub(crate) fn valid_signed_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix('/') else {
        return false;
    };
    if rest.is_empty() || path.ends_with('/') {
        return false;
    }
    rest.split('/').all(|seg| {
        let mut bytes = seg.bytes();
        bytes.next().is_some_and(|b| b.is_ascii_alphanumeric())
            && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    })
}

/// Validates `object-stores.signed-urls.public-base-url`. Returns `Ok(())` or an error message.
pub(crate) fn check_base_url(raw: &str, local: bool) -> Result<(), String> {
    let Ok(parsed) = Url::parse(raw) else {
        return Err("must be an absolute URL without user, query or fragment".to_owned());
    };
    if parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("must be an absolute URL without user, query or fragment".to_owned());
    }
    match parsed.scheme() {
        "https" => Ok(()),
        "http" if local => Ok(()),
        "http" => {
            Err("must be https (http is allowed only when APP_ENV is local or test)".to_owned())
        }
        _ => Err("must be an https URL".to_owned()),
    }
}

struct SignedFields<'a> {
    key: &'a str,
    exp: i64,
    content_type: &'a str,
    length: &'a str,
    download: &'a str,
    upload_id: &'a str,
    part: &'a str,
}

fn compute_mac(
    key: &SigningKey,
    method: &str,
    store: &str,
    fields: &SignedFields<'_>,
) -> Option<[u8; 32]> {
    let mut mac = HmacSha256::new_from_slice(&key.secret).ok()?;
    let exp_str = fields.exp.to_string();
    for field in [
        SIGNED_FORMAT,
        method,
        store,
        fields.key,
        exp_str.as_str(),
        fields.content_type,
        fields.length,
        fields.download,
        fields.upload_id,
        fields.part,
    ] {
        mac.update(field.as_bytes());
        mac.update(b"\n");
    }
    let result = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&result);
    Some(out)
}

fn query_escape(value: &str) -> String {
    form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

/// Signs and verifies application-route URLs for all `memory` and `folder` stores of an
/// application.
#[derive(Debug)]
pub(crate) struct UrlSigner {
    keys: Vec<SigningKey>,
    /// `{public-base-url}{signed-path}` with no trailing slash, or empty when no public base URL
    /// is configured.
    base: String,
    clock: Arc<dyn Clock>,
}

impl UrlSigner {
    pub(crate) fn new(keys: Vec<SigningKey>, base: String, clock: Arc<dyn Clock>) -> Self {
        Self { keys, base, clock }
    }

    fn by_kid(&self, kid: &str) -> Option<&SigningKey> {
        self.keys.iter().find(|k| k.kid == kid)
    }

    fn sign(
        &self,
        store: &str,
        method: &str,
        mut fields: SignedFields<'_>,
        expires: Duration,
    ) -> Result<SignedUrl, ObjectStoreError> {
        if self.base.is_empty() {
            return Err(ObjectStoreError::Unsupported(format!(
                "object store '{store}' cannot sign URLs: object-stores.signed-urls.public-base-url is not set, and the signed routes must be mounted"
            )));
        }
        let Some(key) = self.keys.first() else {
            return Err(ObjectStoreError::Unsupported(format!(
                "object store '{store}' cannot sign URLs: no signing key is configured"
            )));
        };
        let signed_dur = SignedDuration::try_from(expires)
            .map_err(|_| ObjectStoreError::Argument("expiry duration out of range".to_owned()))?;
        let raw_at =
            self.clock.now().checked_add(signed_dur).map_err(|_| {
                ObjectStoreError::Argument("expiry timestamp out of range".to_owned())
            })?;
        let exp_secs = raw_at.as_second();
        let expires_at = Timestamp::from_second(exp_secs)
            .map_err(|_| ObjectStoreError::Argument("expiry timestamp out of range".to_owned()))?;
        fields.exp = exp_secs;

        let tag = compute_mac(key, method, store, &fields)
            .ok_or_else(|| ObjectStoreError::failed("cannot compute HMAC-SHA256"))?;
        let sig = URL_SAFE_NO_PAD.encode(tag);

        let exp_str = exp_secs.to_string();
        let mut url = String::with_capacity(self.base.len() + store.len() + 128);
        url.push_str(&self.base);
        url.push('/');
        url.push_str(store);
        url.push_str("?v=1");
        let mut add = |name: &str, val: &str| {
            if !val.is_empty() {
                url.push('&');
                url.push_str(name);
                url.push('=');
                url.push_str(&query_escape(val));
            }
        };
        add("key", fields.key);
        add("exp", &exp_str);
        add("ct", fields.content_type);
        add("len", fields.length);
        add("dl", fields.download);
        add("upload", fields.upload_id);
        add("part", fields.part);
        add("kid", &key.kid);
        add("sig", &sig);

        let mut headers = BTreeMap::new();
        if !fields.content_type.is_empty() {
            headers.insert("Content-Type".to_owned(), fields.content_type.to_owned());
        }
        Ok(SignedUrl {
            method: method.to_owned(),
            url,
            headers,
            expires_at,
        })
    }

    pub(crate) fn read(
        &self,
        store: &str,
        key: &str,
        options: &ReadUrlOptions,
    ) -> Result<SignedUrl, ObjectStoreError> {
        let expires = options.expires.unwrap_or(DEFAULT_URL_EXPIRY);
        self.sign(
            store,
            "GET",
            SignedFields {
                key,
                exp: 0,
                content_type: "",
                length: "",
                download: options.download_as.as_deref().unwrap_or(""),
                upload_id: "",
                part: "",
            },
            expires,
        )
    }

    pub(crate) fn write(
        &self,
        store: &str,
        key: &str,
        options: &WriteUrlOptions,
    ) -> Result<SignedUrl, ObjectStoreError> {
        let expires = options.expires.unwrap_or(DEFAULT_URL_EXPIRY);
        let ct = content_type_or_default(&options.content_type);
        let len_str = options.size.to_string();
        self.sign(
            store,
            "PUT",
            SignedFields {
                key,
                exp: 0,
                content_type: ct,
                length: &len_str,
                download: "",
                upload_id: "",
                part: "",
            },
            expires,
        )
    }

    pub(crate) fn part(
        &self,
        store: &str,
        upload: &Upload,
        part_number: u32,
        options: &PartUrlOptions,
    ) -> Result<SignedUrl, ObjectStoreError> {
        let expires = options.expires.unwrap_or(DEFAULT_URL_EXPIRY);
        let len_str = options.size.to_string();
        let part_str = part_number.to_string();
        self.sign(
            store,
            "PUT",
            SignedFields {
                key: &upload.key,
                exp: 0,
                content_type: "",
                length: &len_str,
                download: "",
                upload_id: &upload.id,
                part: &part_str,
            },
            expires,
        )
    }

    /// Verifies a signed HTTP request according to contract section 13.3.
    pub(crate) fn verify(
        &self,
        method: &str,
        store_name: &str,
        raw_query: &str,
        resolve_store: impl FnOnce(&str) -> Option<Arc<dyn ObjectStore>>,
    ) -> Result<SignedRequest, SignedUrlError> {
        let method = if method == "HEAD" { "GET" } else { method };
        if method != "GET" && method != "PUT" {
            return Err(SignedUrlError::Invalid(
                "the method is not GET or PUT".to_owned(),
            ));
        }

        let pairs = parse_query_strict(raw_query)
            .map_err(|()| SignedUrlError::Invalid("the query string is malformed".to_owned()))?;

        // Step 1: no contract parameter appears twice; unknown parameters are ignored.
        let mut params: BTreeMap<&str, String> = BTreeMap::new();
        for (k, v) in pairs {
            if let Some(&known) = SIGNED_PARAMS.iter().find(|&&name| name == k) {
                if params.contains_key(known) {
                    return Err(SignedUrlError::Invalid(format!(
                        "the parameter {known} appears twice"
                    )));
                }
                params.insert(known, v);
            }
        }

        // Step 2: v is 1.
        if params.get("v").map(String::as_str) != Some("1") {
            return Err(SignedUrlError::Invalid("v is not 1".to_owned()));
        }

        let key = params.get("key").ok_or_else(|| {
            SignedUrlError::Invalid("key, exp, kid and sig are required".to_owned())
        })?;
        let exp_raw = params.get("exp").ok_or_else(|| {
            SignedUrlError::Invalid("key, exp, kid and sig are required".to_owned())
        })?;
        let exp = parse_decimal(exp_raw).ok_or_else(|| {
            SignedUrlError::Invalid("key, exp, kid and sig are required".to_owned())
        })?;
        let kid = params.get("kid").ok_or_else(|| {
            SignedUrlError::Invalid("key, exp, kid and sig are required".to_owned())
        })?;
        let sig_raw = params.get("sig").ok_or_else(|| {
            SignedUrlError::Invalid("key, exp, kid and sig are required".to_owned())
        })?;

        let has = |name: &str| params.contains_key(name);
        let get = |name: &str| params.get(name).map_or("", String::as_str);

        // Step 3: parameter shape fits the method.
        let mut size: u64 = 0;
        let mut is_part = false;
        let mut upload_out: Option<Upload> = None;
        let mut part_out: Option<u32> = None;

        if method == "GET" {
            if has("ct") || has("len") || has("upload") || has("part") {
                return Err(SignedUrlError::Invalid(
                    "a read URL carries no ct, len, upload or part".to_owned(),
                ));
            }
        } else {
            if has("dl") || !has("len") {
                return Err(SignedUrlError::Invalid(
                    "a write URL carries len and no dl".to_owned(),
                ));
            }
            if has("upload") && has("part") && !has("ct") {
                let n = parse_decimal(get("part"))
                    .and_then(|v| u32::try_from(v).ok())
                    .filter(|n| (1..=MAX_PARTS).contains(n))
                    .ok_or_else(|| {
                        SignedUrlError::Invalid("part is not a part number".to_owned())
                    })?;
                is_part = true;
                part_out = Some(n);
                upload_out = Some(Upload {
                    key: key.clone(),
                    id: get("upload").to_owned(),
                });
            } else if has("ct") && !has("upload") && !has("part") {
                // Whole-value PUT.
            } else {
                return Err(SignedUrlError::Invalid(
                    "a write URL carries either ct, or upload and part".to_owned(),
                ));
            }

            let len_val = parse_decimal(get("len"))
                .and_then(|v| u64::try_from(v).ok())
                .filter(|&v| v >= 1)
                .ok_or_else(|| {
                    SignedUrlError::Invalid("len is not a length of at least 1".to_owned())
                })?;
            size = len_val;
        }

        // Step 4: kid names a configured key.
        let signing_key = self.by_kid(kid).ok_or_else(|| {
            SignedUrlError::Invalid("kid names no signing key of this application".to_owned())
        })?;

        // Step 5: constant-time HMAC verification.
        let sent = URL_SAFE_NO_PAD
            .decode(sig_raw)
            .map_err(|_| SignedUrlError::Invalid("sig is not base64url".to_owned()))?;
        let want = compute_mac(
            signing_key,
            method,
            store_name,
            &SignedFields {
                key,
                exp,
                content_type: get("ct"),
                length: get("len"),
                download: get("dl"),
                upload_id: get("upload"),
                part: get("part"),
            },
        )
        .ok_or_else(|| SignedUrlError::Invalid("cannot compute HMAC".to_owned()))?;

        if sent.len() != want.len() || !bool::from(sent.as_slice().ct_eq(&want)) {
            return Err(SignedUrlError::Invalid(
                "the signature does not match".to_owned(),
            ));
        }

        // Step 6: expiry checked AFTER signature verification.
        let expired_at = Timestamp::from_second(exp)
            .map_err(|_| SignedUrlError::Invalid("exp is out of range".to_owned()))?;
        if self.clock.now() >= expired_at {
            return Err(SignedUrlError::Expired { expired_at });
        }

        // Step 7: store exists and is served by signed routes, and fields pass their own rules.
        let store = resolve_store(store_name).ok_or_else(|| {
            SignedUrlError::Invalid("the store is not served by the signed routes".to_owned())
        })?;

        let download_as = params.get("dl").filter(|s| !s.is_empty()).cloned();
        let content_type = get("ct").to_owned();

        check_key(key).map_err(|e| SignedUrlError::Invalid(e.to_string()))?;
        if let Some(ref dl) = download_as {
            check_download_name(dl).map_err(|e| SignedUrlError::Invalid(e.to_string()))?;
        }
        if let Some(ref up) = upload_out {
            check_upload(up).map_err(|e| SignedUrlError::Invalid(e.to_string()))?;
        } else if method == "PUT" {
            if content_type.is_empty() {
                return Err(SignedUrlError::Invalid("ct is empty".to_owned()));
            }
            check_content_type(&content_type)
                .map_err(|e| SignedUrlError::Invalid(e.to_string()))?;
        }

        Ok(SignedRequest {
            store,
            method: method.to_owned(),
            key: key.clone(),
            content_type,
            size,
            download_as,
            upload: upload_out,
            part: part_out,
            is_part,
        })
    }
}

/// Parses a non-negative decimal integer with no sign, no leading zero, and at most 18 digits.
fn parse_decimal(s: &str) -> Option<i64> {
    if s.is_empty() || s.len() > 18 || (s.len() > 1 && s.starts_with('0')) {
        return None;
    }
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<i64>().ok()
}

/// Strict query string parser rejecting malformed `%XX` escapes (like Go's `url.ParseQuery`).
fn parse_query_strict(raw: &str) -> Result<Vec<(String, String)>, ()> {
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for part in raw.split('&') {
        if part.is_empty() {
            continue;
        }
        let (k, v) = match part.split_once('=') {
            Some((k, v)) => (k, v),
            None => (part, ""),
        };
        out.push((decode_query_component(k)?, decode_query_component(v)?));
    }
    Ok(out)
}

fn decode_query_component(s: &str) -> Result<String, ()> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return Err(());
                }
                let hi = from_hex(bytes[i + 1]).ok_or(())?;
                let lo = from_hex(bytes[i + 2]).ok_or(())?;
                out.push((hi << 4) | lo);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

fn from_hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
