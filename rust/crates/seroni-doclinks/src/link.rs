//! Document link creation, validation, revocation, token encoding/hashing, and query parsing
//! (`docs/contracts/document-links.md` §§3, 4, 7).

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use jiff::{SignedDuration, Timestamp};
use ring::rand::{SecureRandom, SystemRandom};
use seroni_core::{Context, tsid};
use seroni_db::{DbError, PgTimestamptz, Tx};
use seroni_objectstore::{check_download_name, check_key};
use seroni_usecase::{DomainEvent, ModuleStep, Plan, UseCaseError};
use sha2::{Digest, Sha256};
use thiserror::Error;
use zeroize::Zeroize;

use crate::module::{
    DEFAULT_EXPIRY, ID_PREFIX, ID_PREFIX_STR, Links, LinksInner, MAX_EXPIRY, MAX_USES_LIMIT,
    MIN_EXPIRY, link_base,
};

/// Size of a link's secret in bytes (256 random bits).
pub const SECRET_BYTES: usize = 32;

/// Text length of a base64url-encoded secret without padding (43 characters).
pub const SECRET_TEXT_LEN: usize = 43;

/// Why [`Links::new_link`] or [`Links::revoke`] refused its arguments (contract §4.2, §19).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum InvalidLinkReason {
    /// The [`Context`] belongs to `_platform` rather than a client.
    NoClient,
    /// The named object store does not exist.
    UnknownStore,
    /// The named object store cannot sign read URLs.
    CannotSign,
    /// The object key is invalid (object-stores contract §2).
    InvalidKey,
    /// The object key does not lie under the client's prefix.
    KeyOutsideClient,
    /// The download filename is invalid (object-stores contract §12 rule 4).
    InvalidDownloadName,
    /// The reference is empty, longer than 255 code points, or contains a control character.
    InvalidReference,
    /// The expiry is outside `MIN_EXPIRY..=MAX_EXPIRY` (1 hour to 90 days).
    InvalidExpiry,
    /// The use limit is outside `1..=MAX_USES_LIMIT` (1 to 1,000).
    InvalidMaxUses,
    /// The revocation id is not `dl_` followed by a canonical 13-character TSID.
    InvalidId,
}

impl InvalidLinkReason {
    /// Contract wire string (`NO_CLIENT`, `UNKNOWN_STORE`, ...).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NoClient => "NO_CLIENT",
            Self::UnknownStore => "UNKNOWN_STORE",
            Self::CannotSign => "CANNOT_SIGN",
            Self::InvalidKey => "INVALID_KEY",
            Self::KeyOutsideClient => "KEY_OUTSIDE_CLIENT",
            Self::InvalidDownloadName => "INVALID_DOWNLOAD_NAME",
            Self::InvalidReference => "INVALID_REFERENCE",
            Self::InvalidExpiry => "INVALID_EXPIRY",
            Self::InvalidMaxUses => "INVALID_MAX_USES",
            Self::InvalidId => "INVALID_ID",
        }
    }
}

impl fmt::Display for InvalidLinkReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Refusal of a link or revocation request. Names the field and reason, never the rejected value.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("doclinks: the {field} is refused ({reason})")]
pub struct InvalidLinkError {
    /// Machine-readable refusal reason.
    pub reason: InvalidLinkReason,
    /// Name of the offending field (never its value).
    pub field: &'static str,
}

impl InvalidLinkError {
    pub(crate) const fn new(reason: InvalidLinkReason, field: &'static str) -> Self {
        Self { reason, field }
    }
}

/// Errors returned by [`Links::write`] when writing a link row in a caller-owned transaction.
#[derive(Debug, Error)]
pub enum WriteLinkError {
    /// The link was created by a different [`Links`] instance.
    #[error("doclinks: the link was made by another Links")]
    ForeignLink,
    /// The database insert failed.
    #[error("doclinks: writing link {id}: {source}")]
    Database {
        /// The link id (not secret).
        id: String,
        /// Underlying database error.
        #[source]
        source: DbError,
    },
}

/// What a document link grants access to: one value in one object store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Document {
    /// Name of the object store.
    pub store: String,
    /// Object key under the client's prefix. Write each document to its own key and never
    /// overwrite it.
    pub key: String,
    /// Optional attachment download filename (`Content-Disposition: attachment; filename="..."`).
    /// Stored in plain text: never put a person's name here.
    pub download_as: Option<String>,
}

impl Document {
    /// Creates a document descriptor without a download filename (the browser decides whether to
    /// display or download).
    #[must_use]
    pub fn new(store: impl Into<String>, key: impl Into<String>) -> Self {
        Self {
            store: store.into(),
            key: key.into(),
            download_as: None,
        }
    }

    /// Sets the optional download filename (`Content-Disposition: attachment`).
    #[must_use]
    pub fn with_download_as(mut self, name: impl Into<String>) -> Self {
        self.download_as = Some(name.into());
        self
    }
}

/// Options controlling expiry and optional use limit when creating a link.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LinkOptions {
    /// Lifetime from creation (`MIN_EXPIRY..=MAX_EXPIRY`); `None` uses [`DEFAULT_EXPIRY`] (30 days).
    pub expires: Option<Duration>,
    /// Optional redirect limit (`1..=MAX_USES_LIMIT`); `None` means unlimited until expiry.
    pub max_uses: Option<i32>,
}

impl LinkOptions {
    /// Default options: 30-day expiry, no use limit.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Creates options with the given expiry duration (1 hour to 90 days).
    #[must_use]
    pub const fn expires_in(expires: Duration) -> Self {
        Self {
            expires: Some(expires),
            max_uses: None,
        }
    }

    /// Sets the expiry duration (1 hour to 90 days).
    #[must_use]
    pub const fn with_expires(mut self, expires: Duration) -> Self {
        self.expires = Some(expires);
        self
    }

    /// Sets the maximum number of successful redirects (1 to 1,000).
    ///
    /// Note that mail security scanners often fetch links before the recipient clicks; limits
    /// below ~5 are frequently spent before a human opens the link.
    #[must_use]
    pub const fn with_max_uses(mut self, max_uses: i32) -> Self {
        self.max_uses = Some(max_uses);
        self
    }
}

#[derive(Clone)]
struct LinkRow {
    id: String,
    client_id: String,
    token_hash: [u8; SECRET_BYTES],
    store: String,
    object_key: String,
    download_name: Option<String>,
    reference: String,
    created_at: Timestamp,
    expires_at: Timestamp,
    max_uses: Option<i32>,
    principal_id: Option<String>,
    correlation_id: String,
}

/// A newly created document link ready to be written via [`Link::step`] (inside a use case plan)
/// or [`Links::write`] (in a caller-owned transaction).
///
/// The bearer URL is a credential:
/// - [`fmt::Display`] and [`fmt::Debug`] always print redacted (`[document link dl_...]`) and
///   never expose the URL or secret.
/// - `serde::Serialize` is intentionally not implemented so a link cannot be serialized into JSON
///   by accident.
/// - The URL buffer is zeroized on drop.
/// - Pass [`Link::url`] only into the message body that carries it; use [`Link::id`] everywhere
///   else.
#[derive(Clone)]
pub struct Link {
    inner: Arc<LinksInner>,
    cx: Context,
    url: String,
    row: LinkRow,
}

/// Alias for [`Link`] representing an uncommitted link created by [`Links::new_link`].
pub type PendingLink = Link;

impl Drop for Link {
    fn drop(&mut self) {
        self.url.zeroize();
    }
}

impl fmt::Display for Link {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[document link {}]", self.row.id)
    }
}

impl fmt::Debug for Link {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[document link {}]", self.row.id)
    }
}

impl Link {
    /// The link's non-secret id (`dl_<TSID>`), safe for logs, spans, events, and revocation.
    #[must_use]
    pub fn id(&self) -> &str {
        &self.row.id
    }

    /// The bearer URL carrying the secret (`{base}{path}/{id}?k={secret}`).
    ///
    /// Put this only into the message that carries it; never log it or include it in events,
    /// spans, audit rows, or API responses.
    #[must_use]
    pub fn url(&self) -> &str {
        &self.url
    }

    /// The instant when this link expires.
    #[must_use]
    pub const fn expires_at(&self) -> Timestamp {
        self.row.expires_at
    }

    /// The optional maximum number of redirects allowed for this link.
    #[must_use]
    pub const fn max_uses(&self) -> Option<i32> {
        self.row.max_uses
    }

    /// Returns the [`ModuleStep`] that inserts this link's row inside the use case's transaction
    /// and logs/counts it once the transaction commits.
    #[must_use]
    pub fn step(&self) -> ModuleStep<'static> {
        let row_for_insert = self.row.clone();
        let inner_for_report = Arc::clone(&self.inner);
        let id = self.row.id.clone();
        let client_id = self.row.client_id.clone();
        let store = self.row.store.clone();
        let expires_at = self.row.expires_at;

        ModuleStep::steps([
            ModuleStep::statement(&self.cx, move |tx: &mut Tx| {
                let row = row_for_insert.clone();
                Box::pin(async move {
                    insert_row(tx, &row).await.map_err(UseCaseError::from)?;
                    Ok(())
                })
            }),
            ModuleStep::after_commit(move || {
                report_created(&inner_for_report, &id, &client_id, &store, expires_at);
            }),
        ])
    }

    /// Convenience helper appending [`Link::step`] to `plan` (in plan order).
    #[must_use]
    pub fn add_to<'a, E: DomainEvent + 'a>(&self, plan: Plan<'a, E>) -> Plan<'a, E> {
        plan.and_step(self.step())
    }
}

/// Target selector for [`Links::revoke`] (contract §7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Revocation {
    /// Revoke the single link with this `dl_<TSID>` id (scoped to the `Context`'s client).
    ById(String),
    /// Revoke every unrevoked link of the `Context`'s client carrying this reference.
    ByReference(String),
}

impl Revocation {
    /// Revokes the link with `id`, if it belongs to the `Context`'s client.
    #[must_use]
    pub fn by_id(id: impl Into<String>) -> Self {
        Self::ById(id.into())
    }

    /// Revokes all links of the `Context`'s client under `reference`.
    #[must_use]
    pub fn by_reference(reference: impl Into<String>) -> Self {
        Self::ByReference(reference.into())
    }
}

const INSERT_SQL: &str = "\
INSERT INTO fw_document_links (
    id, client_id, token_hash, store, object_key, download_name, reference,
    created_at, expires_at, max_uses, principal_id, correlation_id
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)";

async fn insert_row(tx: &mut Tx, row: &LinkRow) -> Result<(), DbError> {
    sqlx::query(INSERT_SQL)
        .bind(&row.id)
        .bind(&row.client_id)
        .bind(row.token_hash.as_slice())
        .bind(&row.store)
        .bind(&row.object_key)
        .bind(row.download_name.as_deref())
        .bind(&row.reference)
        .bind(PgTimestamptz(row.created_at))
        .bind(PgTimestamptz(row.expires_at))
        .bind(row.max_uses)
        .bind(row.principal_id.as_deref())
        .bind(&row.correlation_id)
        .execute(tx.conn())
        .await?;
    Ok(())
}

fn report_created(
    inner: &LinksInner,
    id: &str,
    client_id: &str,
    store: &str,
    expires_at: Timestamp,
) {
    inner.created.inc();
    tracing::info!(
        link_id = %id,
        client = %client_id,
        store = %store,
        expires_at = %expires_at,
        "document link created"
    );
}

impl Links {
    /// Creates a new document link for `cx.client()` without writing to the database (contract
    /// §4).
    ///
    /// Add [`Link::step`] to the use case's [`Plan`], or call [`Links::write`] inside a
    /// caller-owned transaction alongside the message that carries the link.
    ///
    /// # Errors
    ///
    /// [`InvalidLinkError`] naming the offending field and [`InvalidLinkReason`], never the value.
    pub fn new_link(
        &self,
        cx: &Context,
        doc: Document,
        reference: &str,
        opts: LinkOptions,
    ) -> Result<Link, InvalidLinkError> {
        let client = cx.client();
        if client.is_platform() {
            return Err(InvalidLinkError::new(InvalidLinkReason::NoClient, "client"));
        }
        if self.inner.stores.get(&doc.store).is_none() {
            return Err(InvalidLinkError::new(
                InvalidLinkReason::UnknownStore,
                "store",
            ));
        }
        if !self.inner.signs.get(&doc.store).copied().unwrap_or(false) {
            return Err(InvalidLinkError::new(
                InvalidLinkReason::CannotSign,
                "store",
            ));
        }
        if check_key(&doc.key).is_err() {
            return Err(InvalidLinkError::new(InvalidLinkReason::InvalidKey, "key"));
        }
        let required_prefix = (self.inner.prefix)(client);
        if !doc.key.starts_with(&required_prefix) {
            return Err(InvalidLinkError::new(
                InvalidLinkReason::KeyOutsideClient,
                "key",
            ));
        }
        let download_name = match doc.download_as {
            Some(name) if !name.is_empty() => {
                if check_download_name(&name).is_err() {
                    return Err(InvalidLinkError::new(
                        InvalidLinkReason::InvalidDownloadName,
                        "download name",
                    ));
                }
                Some(name)
            }
            Some(_) | None => None,
        };
        if !valid_reference(reference) {
            return Err(InvalidLinkError::new(
                InvalidLinkReason::InvalidReference,
                "reference",
            ));
        }
        let expiry = opts.expires.unwrap_or(DEFAULT_EXPIRY);
        if expiry < MIN_EXPIRY || expiry > MAX_EXPIRY {
            return Err(InvalidLinkError::new(
                InvalidLinkReason::InvalidExpiry,
                "expiry",
            ));
        }
        if let Some(max_uses) = opts.max_uses
            && !(1..=MAX_USES_LIMIT).contains(&max_uses)
        {
            return Err(InvalidLinkError::new(
                InvalidLinkReason::InvalidMaxUses,
                "use limit",
            ));
        }

        let mut secret = [0u8; SECRET_BYTES];
        let rng = SystemRandom::new();
        if rng.fill(&mut secret).is_err() {
            return Err(InvalidLinkError::new(
                InvalidLinkReason::InvalidKey,
                "random source",
            ));
        }
        let token_hash = hash_secret(&secret);
        let id = self.inner.ids.generate_prefixed(ID_PREFIX);
        let url = build_link_url(&self.inner.base, &id, &secret);
        secret.zeroize();

        let created_at = self.inner.clock.now();
        let expiry_signed = SignedDuration::try_from(expiry)
            .map_err(|_| InvalidLinkError::new(InvalidLinkReason::InvalidExpiry, "expiry"))?;
        let expires_at = created_at
            .checked_add(expiry_signed)
            .map_err(|_| InvalidLinkError::new(InvalidLinkReason::InvalidExpiry, "expiry"))?;

        let row = LinkRow {
            id,
            client_id: client.as_str().to_owned(),
            token_hash,
            store: doc.store,
            object_key: doc.key,
            download_name,
            reference: reference.to_owned(),
            created_at,
            expires_at,
            max_uses: opts.max_uses,
            principal_id: cx.principal().map(|p| p.as_str().to_owned()),
            correlation_id: cx.correlation().as_str().to_owned(),
        };

        Ok(Link {
            inner: Arc::clone(&self.inner),
            cx: cx.clone(),
            url,
            row,
        })
    }

    /// Writes `link` inside the caller's transaction `tx` (contract §4.1: for notification
    /// receivers outside a use case).
    ///
    /// Refuses links created by another [`Links`] instance. Counts and logs on write because the
    /// module does not observe the caller's commit.
    ///
    /// # Errors
    ///
    /// [`WriteLinkError::ForeignLink`] if `link` was created by a different [`Links`], or
    /// [`WriteLinkError::Database`] if the SQL insert fails.
    pub async fn write(&self, tx: &mut Tx, link: &Link) -> Result<(), WriteLinkError> {
        if !Arc::ptr_eq(&self.inner, &link.inner) {
            return Err(WriteLinkError::ForeignLink);
        }
        insert_row(tx, &link.row)
            .await
            .map_err(|source| WriteLinkError::Database {
                id: link.row.id.clone(),
                source,
            })?;
        report_created(
            &self.inner,
            &link.row.id,
            &link.row.client_id,
            &link.row.store,
            link.row.expires_at,
        );
        Ok(())
    }

    /// Returns a [`ModuleStep`] that revokes matching unrevoked links belonging to `cx.client()`
    /// inside the use case's transaction (contract §7).
    ///
    /// Links created after this step (including in the same plan) are untouched, and revoking zero
    /// rows is not an error.
    ///
    /// # Errors
    ///
    /// [`InvalidLinkError`] with `NO_CLIENT`, `INVALID_ID`, or `INVALID_REFERENCE`.
    pub fn revoke(
        &self,
        cx: &Context,
        which: Revocation,
    ) -> Result<ModuleStep<'static>, InvalidLinkError> {
        if cx.client().is_platform() {
            return Err(InvalidLinkError::new(InvalidLinkReason::NoClient, "client"));
        }
        let (sql, value) = match which {
            Revocation::ById(id) => {
                if !is_valid_id(&id) {
                    return Err(InvalidLinkError::new(InvalidLinkReason::InvalidId, "id"));
                }
                (
                    "UPDATE fw_document_links SET revoked_at = $3, revoked_correlation_id = $4 \
                     WHERE client_id = $1 AND id = $2 AND revoked_at IS NULL",
                    id,
                )
            }
            Revocation::ByReference(reference) => {
                if !valid_reference(&reference) {
                    return Err(InvalidLinkError::new(
                        InvalidLinkReason::InvalidReference,
                        "reference",
                    ));
                }
                (
                    "UPDATE fw_document_links SET revoked_at = $3, revoked_correlation_id = $4 \
                     WHERE client_id = $1 AND reference = $2 AND revoked_at IS NULL",
                    reference,
                )
            }
        };

        let client_id = cx.client().as_str().to_owned();
        let correlation_id = cx.correlation().as_str().to_owned();
        let revoked_count = Arc::new(AtomicU64::new(0));

        let clock = Arc::clone(&self.inner.clock);
        let stmt_client = client_id.clone();
        let stmt_count = Arc::clone(&revoked_count);

        let report_inner = Arc::clone(&self.inner);
        let report_client = client_id;
        let report_count = revoked_count;

        Ok(ModuleStep::steps([
            ModuleStep::statement(cx, move |tx: &mut Tx| {
                let client = stmt_client.clone();
                let val = value.clone();
                let corr = correlation_id.clone();
                let clock = Arc::clone(&clock);
                let count = Arc::clone(&stmt_count);
                Box::pin(async move {
                    let now = clock.now();
                    let res = sqlx::query(sql)
                        .bind(&client)
                        .bind(&val)
                        .bind(PgTimestamptz(now))
                        .bind(&corr)
                        .execute(tx.conn())
                        .await
                        .map_err(UseCaseError::from)?;
                    count.store(res.rows_affected(), Ordering::Relaxed);
                    Ok(())
                })
            }),
            ModuleStep::after_commit(move || {
                let n = report_count.load(Ordering::Relaxed);
                if n == 0 {
                    return;
                }
                if let Ok(series) = report_inner.revoked.labels(&[]) {
                    series.inc_by(n as f64);
                }
                tracing::info!(
                    client = %report_client,
                    revoked = n,
                    "document links revoked"
                );
            }),
        ]))
    }
}

/// Encodes a 32-byte link secret as 43 canonical unpadded base64url characters (contract §3).
#[must_use]
pub fn encode_secret(secret: &[u8; SECRET_BYTES]) -> String {
    URL_SAFE_NO_PAD.encode(secret)
}

/// Computes the 32-byte SHA-256 digest stored in `fw_document_links.token_hash` (contract §3).
#[must_use]
pub fn hash_secret(secret: &[u8; SECRET_BYTES]) -> [u8; SECRET_BYTES] {
    let digest = Sha256::digest(secret);
    let mut out = [0u8; SECRET_BYTES];
    out.copy_from_slice(&digest);
    out
}

/// Formats a complete document-link URL from its public base URL, route path, link id, and
/// 32-byte secret: `{base without trailing '/'}{path}/{id}?k={secret}`.
#[must_use]
pub fn format_link_url(
    public_base_url: &str,
    path: &str,
    id: &str,
    secret: &[u8; SECRET_BYTES],
) -> String {
    build_link_url(&link_base(public_base_url, path), id, secret)
}

fn build_link_url(base_with_path: &str, id: &str, secret: &[u8; SECRET_BYTES]) -> String {
    format!("{base_with_path}/{id}?k={}", encode_secret(secret))
}

/// Parses a raw HTTP query string (without leading `?`) and extracts the 32-byte secret from the
/// `k` parameter (contract §§3, 5.1 step 3).
///
/// Rules fixed by `conformance/document-links/links.json`:
/// - Exactly one parameter named exactly `k` (case-sensitive; duplicates refused).
/// - Value is exactly 43 canonical base64url characters without padding (no percent-decoding, no
///   standard `+`/`/` alphabet, trailing spare bits must be zero).
/// - Any other parameters (e.g. `utm_*`) are ignored.
#[must_use]
pub fn parse_secret_query(raw_query: &str) -> Option<[u8; SECRET_BYTES]> {
    if raw_query.is_empty() {
        return None;
    }
    let mut found: Option<&str> = None;
    let mut count: usize = 0;
    for part in raw_query.split('&') {
        let (name, value) = match part.split_once('=') {
            Some((n, v)) => (n, v),
            None => (part, ""),
        };
        if name != "k" {
            continue;
        }
        count += 1;
        found = Some(value);
    }
    if count != 1 {
        return None;
    }
    let value = found?;
    if value.len() != SECRET_TEXT_LEN {
        return None;
    }
    let decoded = URL_SAFE_NO_PAD.decode(value).ok()?;
    let bytes: [u8; SECRET_BYTES] = decoded.try_into().ok()?;
    // Enforce strict canonical encoding (rejects non-zero trailing spare bits and non-canonical input).
    if encode_secret(&bytes) != value {
        return None;
    }
    Some(bytes)
}

/// Reports whether `id` is `dl_` followed by a canonical 13-character uppercase Crockford TSID
/// (contract §§3, 5.1 step 3).
#[must_use]
pub fn is_valid_id(id: &str) -> bool {
    let Some(rest) = id
        .strip_prefix(ID_PREFIX_STR)
        .and_then(|s| s.strip_prefix('_'))
    else {
        return false;
    };
    if rest.len() != tsid::LENGTH {
        return false;
    }
    tsid::decode(rest).is_some_and(|v| tsid::encode(v) == rest)
}

/// Reports whether `reference` satisfies the contract rule (mail contract §3): 1 to 255 Unicode
/// code points, no control characters.
#[must_use]
pub fn valid_reference(reference: &str) -> bool {
    let count = reference.chars().count();
    (1..=255).contains(&count) && !reference.chars().any(char::is_control)
}
