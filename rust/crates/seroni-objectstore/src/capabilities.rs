//! Optional object-store capabilities beside the whole-value operations (object-stores contract
//! sections 10 to 16): signed URLs, streaming, listing, and multipart uploads.
//!
//! Each capability is an optional trait ([`Presigner`], [`Streamer`], [`Lister`], [`Multiparter`]).
//! Applications call the module functions ([`read_url`], [`write_url`], [`open_stream`],
//! [`write_stream`], [`list`], [`start_upload`], [`part_url`], [`write_part`], [`complete_upload`],
//! [`abort_upload`], [`abort_expired_uploads`]), which validate arguments and return
//! [`ObjectStoreError::Unsupported`] when a driver does not implement the capability.

use std::collections::BTreeMap;
use std::fmt;
use std::io;
use std::pin::Pin;
use std::time::Duration;

use jiff::Timestamp;
use seroni_core::BoxFuture;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::key::{check_download_name, check_key, check_prefix, printable};
use crate::store::{ObjectStore, ObjectStoreError, check_content_type, content_type_or_default};

/// Largest value a streamed write, a write URL, or a multipart upload may store on the `folder`
/// and `s3` drivers unless told otherwise: 5 GiB.
pub const DEFAULT_MAX_STREAM_BYTES: u64 = 5 * 1024 * 1024 * 1024;

/// Default lifetime of a signed URL when no expiry is given: 15 minutes.
pub const DEFAULT_URL_EXPIRY: Duration = Duration::from_secs(15 * 60);

/// Shortest allowed lifetime of a signed URL: 1 second.
pub const MIN_URL_EXPIRY: Duration = Duration::from_secs(1);

/// Longest allowed lifetime of a signed URL: 7 days (the maximum S3 SigV4 allows).
pub const MAX_URL_EXPIRY: Duration = Duration::from_secs(7 * 24 * 3600);

/// Minimum byte size of every part of a multipart upload except the last: 5 MiB.
pub const MIN_PART_BYTES: u64 = 5 * 1024 * 1024;

/// Maximum part number in a multipart upload: 10,000.
pub const MAX_PARTS: u32 = 10_000;

/// Maximum (and default) number of entries returned in one listing page: 1,000.
pub const MAX_LIST_LIMIT: usize = 1_000;

/// Maximum length of an upload id, in characters.
pub const MAX_UPLOAD_ID_LENGTH: usize = 1_024;

const REDACTED_URL: &str = "[signed url]";

/// A boxed async byte reader used by streaming and multipart operations.
pub type BoxAsyncRead<'a> = Pin<Box<dyn AsyncRead + Send + 'a>>;

/// A URL giving whoever holds it one kind of access to one key until it expires.
///
/// It is a credential: both [`fmt::Display`] and [`fmt::Debug`] always redact it as
/// `[signed url]` so it never leaks into logs, spans, or error messages. Use [`Self::url`] only
/// when handing it to the client it was signed for.
#[derive(Clone, PartialEq, Eq)]
pub struct SignedUrl {
    /// HTTP method accepted by this URL (`"GET"` or `"PUT"`).
    pub method: String,
    /// The absolute URL.
    pub url: String,
    /// Headers the client must send with these exact values (`Content-Type` for a write).
    pub headers: BTreeMap<String, String>,
    /// When the URL stops working.
    pub expires_at: Timestamp,
}

impl SignedUrl {
    /// The HTTP method (`"GET"` or `"PUT"`).
    #[must_use]
    pub fn method(&self) -> &str {
        &self.method
    }

    /// The absolute signed URL. Treat as a credential and never log it.
    #[must_use]
    pub fn url(&self) -> &str {
        &self.url
    }

    /// The headers the client must send verbatim.
    #[must_use]
    pub fn headers(&self) -> &BTreeMap<String, String> {
        &self.headers
    }

    /// The instant when this URL expires.
    #[must_use]
    pub const fn expires_at(&self) -> Timestamp {
        self.expires_at
    }
}

impl fmt::Display for SignedUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(REDACTED_URL)
    }
}

impl fmt::Debug for SignedUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(REDACTED_URL)
    }
}

/// Options for [`read_url`]. Default is a URL expiring after [`DEFAULT_URL_EXPIRY`] with no
/// download filename.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReadUrlOptions {
    /// How long the URL works ([`MIN_URL_EXPIRY`] to [`MAX_URL_EXPIRY`]); `None` means
    /// [`DEFAULT_URL_EXPIRY`].
    pub expires: Option<Duration>,
    /// Optional download filename (`Content-Disposition: attachment; filename="..."`), validated
    /// by [`check_download_name`].
    pub download_as: Option<String>,
}

impl ReadUrlOptions {
    /// Default read URL options (15-minute expiry, no download name).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets the URL expiry duration (1s to 7d).
    #[must_use]
    pub const fn with_expires(mut self, expires: Duration) -> Self {
        self.expires = Some(expires);
        self
    }

    /// Sets the attachment download filename (`Content-Disposition`).
    #[must_use]
    pub fn with_download_as(mut self, name: impl Into<String>) -> Self {
        self.download_as = Some(name.into());
        self
    }
}

/// Options for [`write_url`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteUrlOptions {
    /// Content type stored with the value and required on the `PUT`; `""` means
    /// [`crate::DEFAULT_CONTENT_TYPE`].
    pub content_type: String,
    /// Exact byte size the client must send: at least 1, at most the store's `max_stream_bytes`.
    pub size: u64,
    /// How long the URL works ([`MIN_URL_EXPIRY`] to [`MAX_URL_EXPIRY`]); `None` means
    /// [`DEFAULT_URL_EXPIRY`].
    pub expires: Option<Duration>,
}

impl WriteUrlOptions {
    /// Write URL options for an exact byte `size` (>= 1), default content type and 15-minute
    /// expiry.
    #[must_use]
    pub const fn new(size: u64) -> Self {
        Self {
            content_type: String::new(),
            size,
            expires: None,
        }
    }

    /// Sets the required content type.
    #[must_use]
    pub fn with_content_type(mut self, content_type: impl Into<String>) -> Self {
        self.content_type = content_type.into();
        self
    }

    /// Sets the URL expiry duration (1s to 7d).
    #[must_use]
    pub const fn with_expires(mut self, expires: Duration) -> Self {
        self.expires = Some(expires);
        self
    }
}

/// A stored value opened for streaming reads ([`open_stream`]).
pub struct ObjectStream {
    /// The byte stream.
    pub body: BoxAsyncRead<'static>,
    /// The value's byte size (`None` if an S3-compatible service omitted `Content-Length`).
    pub size: Option<u64>,
    /// The stored content type.
    pub content_type: String,
}

impl fmt::Debug for ObjectStream {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ObjectStream")
            .field("size", &self.size)
            .field("content_type", &self.content_type)
            .finish_non_exhaustive()
    }
}

/// Options for [`write_stream`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WriteStreamOptions {
    /// Content type to store; `""` means [`crate::DEFAULT_CONTENT_TYPE`].
    pub content_type: String,
    /// Exact number of bytes the stream must yield when known; `None` reads until EOF up to the
    /// store's `max_stream_bytes`.
    pub size: Option<u64>,
}

impl WriteStreamOptions {
    /// Default stream write options (default content type, unknown length).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets the content type.
    #[must_use]
    pub fn with_content_type(mut self, content_type: impl Into<String>) -> Self {
        self.content_type = content_type.into();
        self
    }

    /// Sets the exact expected byte size.
    #[must_use]
    pub const fn with_size(mut self, size: u64) -> Self {
        self.size = Some(size);
        self
    }
}

/// Options for [`list`]. Default lists every key from the start up to [`MAX_LIST_LIMIT`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ListOptions {
    /// Limits results to keys starting with this prefix: `""` (all keys), or a valid key
    /// optionally followed by `/`.
    pub prefix: String,
    /// Limits results to keys strictly greater than this cursor (`""` or a valid key).
    pub after: String,
    /// Maximum entries in one page (1 to [`MAX_LIST_LIMIT`]); `None` means [`MAX_LIST_LIMIT`].
    pub limit: Option<usize>,
}

impl ListOptions {
    /// Default list options (all keys, from the start, limit 1,000).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets the listing prefix.
    #[must_use]
    pub fn with_prefix(mut self, prefix: impl Into<String>) -> Self {
        self.prefix = prefix.into();
        self
    }

    /// Sets the pagination cursor (`after`).
    #[must_use]
    pub fn with_after(mut self, after: impl Into<String>) -> Self {
        self.after = after.into();
        self
    }

    /// Sets the page limit (1 to 1,000).
    #[must_use]
    pub const fn with_limit(mut self, limit: usize) -> Self {
        self.limit = Some(limit);
        self
    }
}

/// One entry in a [`ListPage`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListEntry {
    /// The value's key.
    pub key: String,
    /// The value's size in bytes.
    pub size: u64,
}

/// One page of keys returned by [`list`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ListPage {
    /// Entries in ascending byte order of key.
    pub entries: Vec<ListEntry>,
    /// The `after` cursor for the next page, or `None` when the listing is complete.
    pub next: Option<String>,
}

/// An in-progress multipart upload ([`start_upload`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Upload {
    /// The key the completed value will have.
    pub key: String,
    /// The opaque upload id created by the driver.
    pub id: String,
}

/// Options for [`start_upload`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UploadOptions {
    /// Content type stored when the upload completes; `""` means [`crate::DEFAULT_CONTENT_TYPE`].
    pub content_type: String,
}

impl UploadOptions {
    /// Default upload options (`application/octet-stream`).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets the content type.
    #[must_use]
    pub fn with_content_type(mut self, content_type: impl Into<String>) -> Self {
        self.content_type = content_type.into();
        self
    }
}

/// Options for [`part_url`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartUrlOptions {
    /// Exact byte size of this part (at least 1).
    pub size: u64,
    /// How long the URL works ([`MIN_URL_EXPIRY`] to [`MAX_URL_EXPIRY`]); `None` means
    /// [`DEFAULT_URL_EXPIRY`].
    pub expires: Option<Duration>,
}

impl PartUrlOptions {
    /// Part URL options for an exact byte `size` (>= 1) and default 15-minute expiry.
    #[must_use]
    pub const fn new(size: u64) -> Self {
        Self {
            size,
            expires: None,
        }
    }

    /// Sets the URL expiry duration (1s to 7d).
    #[must_use]
    pub const fn with_expires(mut self, expires: Duration) -> Self {
        self.expires = Some(expires);
        self
    }
}

/// A stored part of a multipart upload, passed to [`complete_upload`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Part {
    /// Part number, 1 to [`MAX_PARTS`].
    pub number: u32,
    /// Part tag (`ETag` response header or return value of [`write_part`]), with or without quotes.
    pub etag: String,
}

impl Part {
    /// Creates a part descriptor.
    #[must_use]
    pub fn new(number: u32, etag: impl Into<String>) -> Self {
        Self {
            number,
            etag: etag.into(),
        }
    }
}

/// Optional driver capability for presigned read and write URLs (contract section 12).
pub trait Presigner: Send + Sync {
    /// Signs a read URL (`GET`) for `key`. `options.expires` is always `Some` and in range.
    fn presign_read<'a>(
        &'a self,
        key: &'a str,
        options: ReadUrlOptions,
    ) -> BoxFuture<'a, Result<SignedUrl, ObjectStoreError>>;

    /// Signs a write URL (`PUT`) for `key`. `options.expires` is always `Some` and in range, and
    /// `options.content_type` is normalized (never empty).
    fn presign_write<'a>(
        &'a self,
        key: &'a str,
        options: WriteUrlOptions,
    ) -> BoxFuture<'a, Result<SignedUrl, ObjectStoreError>>;
}

/// Optional driver capability for streaming reads and writes (contract section 14).
pub trait Streamer: Send + Sync {
    /// Opens `key` for streaming reads; returns `Ok(None)` when absent.
    fn open_stream<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<ObjectStream>, ObjectStoreError>>;

    /// Writes `reader` atomically to `key`, enforcing `options.size` when `Some` and the store's
    /// `max_stream_bytes` always.
    fn write_stream<'a>(
        &'a self,
        key: &'a str,
        reader: BoxAsyncRead<'a>,
        options: WriteStreamOptions,
    ) -> BoxFuture<'a, Result<(), ObjectStoreError>>;
}

/// Optional driver capability for prefix listing (contract section 15).
pub trait Lister: Send + Sync {
    /// Lists one page of keys matching `options.prefix` and strictly greater than `options.after`,
    /// ascending, at most `options.limit` (always `Some` and in `1..=MAX_LIST_LIMIT`).
    fn list_page<'a>(
        &'a self,
        options: ListOptions,
    ) -> BoxFuture<'a, Result<ListPage, ObjectStoreError>>;
}

/// Optional driver capability for multipart uploads (contract section 16).
pub trait Multiparter: Send + Sync {
    /// Begins a multipart upload to `key`. `options.content_type` is normalized.
    fn start_upload<'a>(
        &'a self,
        key: &'a str,
        options: UploadOptions,
    ) -> BoxFuture<'a, Result<Upload, ObjectStoreError>>;

    /// Signs a `PUT` URL for one part of `upload`. `options.expires` is always `Some`.
    fn presign_part<'a>(
        &'a self,
        upload: &'a Upload,
        part_number: u32,
        options: PartUrlOptions,
    ) -> BoxFuture<'a, Result<SignedUrl, ObjectStoreError>>;

    /// Stores exactly `size` bytes from `reader` as one part of `upload` and returns its [`Part`].
    fn write_part<'a>(
        &'a self,
        upload: &'a Upload,
        part_number: u32,
        reader: BoxAsyncRead<'a>,
        size: u64,
    ) -> BoxFuture<'a, Result<Part, ObjectStoreError>>;

    /// Completes `upload` from `parts` (validated ascending) atomically and returns the total size.
    /// If the total exceeds `max_stream_bytes`, the driver aborts the upload and returns
    /// [`ObjectStoreError::Argument`].
    fn complete_upload<'a>(
        &'a self,
        upload: &'a Upload,
        parts: &'a [Part],
    ) -> BoxFuture<'a, Result<u64, ObjectStoreError>>;

    /// Aborts `upload` and discards its parts. Unknown uploads are not an error.
    fn abort_upload<'a>(
        &'a self,
        upload: &'a Upload,
    ) -> BoxFuture<'a, Result<(), ObjectStoreError>>;

    /// Aborts every unfinished upload started before `before`, returning how many were aborted.
    fn abort_uploads_before<'a>(
        &'a self,
        before: Timestamp,
    ) -> BoxFuture<'a, Result<usize, ObjectStoreError>>;

    /// Whether the module's background cleanup loop should clean abandoned uploads on this store.
    fn cleans_uploads(&self) -> bool {
        true
    }
}

fn unsupported(store: &dyn ObjectStore, what: &str) -> ObjectStoreError {
    ObjectStoreError::Unsupported(format!(
        "object store '{}' cannot {what}: not supported by this driver",
        store.name()
    ))
}

/// Validates and normalizes an expiry duration (`None` -> [`DEFAULT_URL_EXPIRY`]).
pub(crate) fn check_expiry(expires: Option<Duration>) -> Result<Duration, ObjectStoreError> {
    match expires {
        None => Ok(DEFAULT_URL_EXPIRY),
        Some(d) if d < MIN_URL_EXPIRY || d > MAX_URL_EXPIRY => {
            Err(ObjectStoreError::Argument(format!(
                "a signed URL expires after {}s to {}s, was {}s",
                MIN_URL_EXPIRY.as_secs(),
                MAX_URL_EXPIRY.as_secs(),
                d.as_secs_f64()
            )))
        }
        Some(d) => Ok(d),
    }
}

/// Validates an upload's key and id shape (1 to 1,024 printable ASCII characters without spaces).
///
/// # Errors
///
/// [`ObjectStoreError::Argument`] when invalid.
pub fn check_upload(upload: &Upload) -> Result<(), ObjectStoreError> {
    check_key(&upload.key)?;
    if upload.id.is_empty() || upload.id.len() > MAX_UPLOAD_ID_LENGTH {
        return Err(ObjectStoreError::Argument(format!(
            "an upload id is 1 to {MAX_UPLOAD_ID_LENGTH} characters"
        )));
    }
    if !upload.id.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return Err(ObjectStoreError::Argument(
            "an upload id is printable ASCII without spaces".to_owned(),
        ));
    }
    Ok(())
}

fn check_part_args(upload: &Upload, part_number: u32, size: u64) -> Result<(), ObjectStoreError> {
    check_upload(upload)?;
    if !(1..=MAX_PARTS).contains(&part_number) {
        return Err(ObjectStoreError::Argument(format!(
            "a part number is 1 to {MAX_PARTS}, was {part_number}"
        )));
    }
    if size < 1 {
        return Err(ObjectStoreError::Argument(format!(
            "a part states its exact size, at least 1 byte, was {size}"
        )));
    }
    Ok(())
}

/// Returns a part's ETag without surrounding whitespace and double quotes.
#[must_use]
pub fn bare_etag(tag: &str) -> &str {
    tag.trim().trim_matches('"')
}

/// Validates that `bytes` does not exceed `max_stream_bytes`.
///
/// # Errors
///
/// [`ObjectStoreError::Argument`] when `bytes > max_stream_bytes`.
pub fn check_stream_size(bytes: u64, max_stream_bytes: u64) -> Result<(), ObjectStoreError> {
    if bytes > max_stream_bytes {
        return Err(ObjectStoreError::Argument(format!(
            "content is {bytes} bytes, over the store's stream limit of {max_stream_bytes}"
        )));
    }
    Ok(())
}

/// Validates completion parts against stored parts: each requested part must exist, match its ETag,
/// and every part except the last must be at least [`MIN_PART_BYTES`] (5 MiB). Returns total bytes.
///
/// # Errors
///
/// [`ObjectStoreError::Argument`] when any part is missing, has a mismatched ETag, or violates the
/// minimum part size.
pub fn check_parts<F>(parts: &[Part], mut stored: F) -> Result<u64, ObjectStoreError>
where
    F: FnMut(u32) -> Option<(u64, String)>,
{
    let mut total: u64 = 0;
    for (i, part) in parts.iter().enumerate() {
        let Some((size, tag)) = stored(part.number) else {
            return Err(ObjectStoreError::Argument(format!(
                "part {} was never written",
                part.number
            )));
        };
        if bare_etag(&tag) != bare_etag(&part.etag) {
            return Err(ObjectStoreError::Argument(format!(
                "the tag of part {} does not match the part that is stored",
                part.number
            )));
        }
        if i + 1 < parts.len() && size < MIN_PART_BYTES {
            return Err(ObjectStoreError::Argument(format!(
                "part {} is {size} bytes; every part but the last is at least {MIN_PART_BYTES}",
                part.number
            )));
        }
        total = total.checked_add(size).ok_or_else(|| {
            ObjectStoreError::Argument("multipart upload total size overflows u64".to_owned())
        })?;
    }
    Ok(total)
}

/// Signs a read URL (`GET`) for `key`.
///
/// # Errors
///
/// [`ObjectStoreError::Unsupported`] if the driver cannot sign URLs, [`ObjectStoreError::Argument`]
/// for an invalid key, download name, or expiry, or [`ObjectStoreError::Failed`] on signing failure.
pub async fn read_url(
    store: &dyn ObjectStore,
    key: &str,
    mut options: ReadUrlOptions,
) -> Result<SignedUrl, ObjectStoreError> {
    let presigner = store
        .as_presigner()
        .ok_or_else(|| unsupported(store, "sign URLs"))?;
    check_key(key)?;
    if let Some(ref name) = options.download_as {
        check_download_name(name)?;
        if name.is_empty() {
            options.download_as = None;
        }
    }
    options.expires = Some(check_expiry(options.expires)?);
    presigner.presign_read(key, options).await
}

/// Signs a write URL (`PUT`) for `key` with an exact byte size (>= 1) and content type.
///
/// # Errors
///
/// [`ObjectStoreError::Unsupported`] if the driver cannot sign URLs, [`ObjectStoreError::Argument`]
/// for an invalid key, content type, size, or expiry, or [`ObjectStoreError::Failed`] on failure.
pub async fn write_url(
    store: &dyn ObjectStore,
    key: &str,
    mut options: WriteUrlOptions,
) -> Result<SignedUrl, ObjectStoreError> {
    let presigner = store
        .as_presigner()
        .ok_or_else(|| unsupported(store, "sign URLs"))?;
    check_key(key)?;
    check_content_type(&options.content_type)?;
    if options.size < 1 {
        return Err(ObjectStoreError::Argument(format!(
            "a write URL states the exact size, at least 1 byte, was {}",
            options.size
        )));
    }
    options.expires = Some(check_expiry(options.expires)?);
    options.content_type = content_type_or_default(&options.content_type).to_owned();
    presigner.presign_write(key, options).await
}

/// Opens `key` for streaming reads without a size limit; returns `Ok(None)` when absent.
///
/// # Errors
///
/// [`ObjectStoreError::Unsupported`] if the driver does not stream, [`ObjectStoreError::Argument`]
/// for an invalid key, or [`ObjectStoreError::Failed`] on I/O or service error.
pub async fn open_stream(
    store: &dyn ObjectStore,
    key: &str,
) -> Result<Option<ObjectStream>, ObjectStoreError> {
    let streamer = store
        .as_streamer()
        .ok_or_else(|| unsupported(store, "stream values"))?;
    check_key(key)?;
    streamer.open_stream(key).await
}

/// Streams bytes from `reader` into `key`, replacing any earlier value atomically.
///
/// # Errors
///
/// [`ObjectStoreError::Unsupported`] if the driver does not stream, [`ObjectStoreError::Argument`]
/// for invalid arguments, size mismatch, or exceeding `max_stream_bytes`, or
/// [`ObjectStoreError::Failed`] on I/O or service error.
pub async fn write_stream<R>(
    store: &dyn ObjectStore,
    key: &str,
    reader: R,
    mut options: WriteStreamOptions,
) -> Result<(), ObjectStoreError>
where
    R: AsyncRead + Send,
{
    let streamer = store
        .as_streamer()
        .ok_or_else(|| unsupported(store, "stream values"))?;
    check_key(key)?;
    check_content_type(&options.content_type)?;
    options.content_type = content_type_or_default(&options.content_type).to_owned();
    streamer.write_stream(key, Box::pin(reader), options).await
}

/// Lists keys under `options.prefix` strictly greater than `options.after`, in ascending byte
/// order, up to `options.limit` (default 1,000).
///
/// # Errors
///
/// [`ObjectStoreError::Unsupported`] if the driver cannot list, [`ObjectStoreError::Argument`] for
/// an invalid prefix, cursor, or limit, or [`ObjectStoreError::Failed`] on I/O or service error.
pub async fn list(
    store: &dyn ObjectStore,
    mut options: ListOptions,
) -> Result<ListPage, ObjectStoreError> {
    let lister = store
        .as_lister()
        .ok_or_else(|| unsupported(store, "list keys"))?;
    check_prefix(&options.prefix)?;
    if !options.after.is_empty() {
        check_key(&options.after).map_err(|e| ObjectStoreError::Argument(format!("after: {e}")))?;
    }
    match options.limit {
        None => options.limit = Some(MAX_LIST_LIMIT),
        Some(n) if !(1..=MAX_LIST_LIMIT).contains(&n) => {
            return Err(ObjectStoreError::Argument(format!(
                "a listing's limit is 1 to {MAX_LIST_LIMIT}, was {n}"
            )));
        }
        Some(_) => {}
    }
    lister.list_page(options).await
}

/// Starts a multipart upload to `key`.
///
/// # Errors
///
/// [`ObjectStoreError::Unsupported`] if the driver lacks multipart support,
/// [`ObjectStoreError::Argument`] for an invalid key or content type, or
/// [`ObjectStoreError::Failed`] on I/O or service error.
pub async fn start_upload(
    store: &dyn ObjectStore,
    key: &str,
    mut options: UploadOptions,
) -> Result<Upload, ObjectStoreError> {
    let multiparter = store
        .as_multiparter()
        .ok_or_else(|| unsupported(store, "take multipart uploads"))?;
    check_key(key)?;
    check_content_type(&options.content_type)?;
    options.content_type = content_type_or_default(&options.content_type).to_owned();
    multiparter.start_upload(key, options).await
}

/// Signs a `PUT` URL for one part of `upload`.
///
/// # Errors
///
/// [`ObjectStoreError::Unsupported`], [`ObjectStoreError::Argument`],
/// [`ObjectStoreError::UploadNotFound`], or [`ObjectStoreError::Failed`].
pub async fn part_url(
    store: &dyn ObjectStore,
    upload: &Upload,
    part_number: u32,
    mut options: PartUrlOptions,
) -> Result<SignedUrl, ObjectStoreError> {
    let multiparter = store
        .as_multiparter()
        .ok_or_else(|| unsupported(store, "take multipart uploads"))?;
    check_part_args(upload, part_number, options.size)?;
    options.expires = Some(check_expiry(options.expires)?);
    multiparter.presign_part(upload, part_number, options).await
}

/// Uploads one part of `upload` directly from `reader` (exact `size` bytes) and returns its
/// [`Part`] with ETag.
///
/// # Errors
///
/// [`ObjectStoreError::Unsupported`], [`ObjectStoreError::Argument`],
/// [`ObjectStoreError::UploadNotFound`], or [`ObjectStoreError::Failed`].
pub async fn write_part<R>(
    store: &dyn ObjectStore,
    upload: &Upload,
    part_number: u32,
    reader: R,
    size: u64,
) -> Result<Part, ObjectStoreError>
where
    R: AsyncRead + Send,
{
    let multiparter = store
        .as_multiparter()
        .ok_or_else(|| unsupported(store, "take multipart uploads"))?;
    check_part_args(upload, part_number, size)?;
    multiparter
        .write_part(upload, part_number, Box::pin(reader), size)
        .await
}

/// Completes a multipart upload from `parts` (non-empty, strictly ascending part numbers, each with
/// its ETag) and returns the final object's byte size.
///
/// # Errors
///
/// [`ObjectStoreError::Unsupported`], [`ObjectStoreError::Argument`],
/// [`ObjectStoreError::UploadNotFound`], or [`ObjectStoreError::Failed`].
pub async fn complete_upload(
    store: &dyn ObjectStore,
    upload: &Upload,
    parts: &[Part],
) -> Result<u64, ObjectStoreError> {
    let multiparter = store
        .as_multiparter()
        .ok_or_else(|| unsupported(store, "take multipart uploads"))?;
    check_upload(upload)?;
    if parts.is_empty() {
        return Err(ObjectStoreError::Argument(
            "an upload is completed with at least one part".to_owned(),
        ));
    }
    let mut last: u32 = 0;
    for part in parts {
        if !(1..=MAX_PARTS).contains(&part.number) {
            return Err(ObjectStoreError::Argument(format!(
                "a part number is 1 to {MAX_PARTS}, was {}",
                part.number
            )));
        }
        if part.number <= last {
            return Err(ObjectStoreError::Argument(format!(
                "parts are given in ascending order of number, each once (part {} after part {last})",
                part.number
            )));
        }
        if bare_etag(&part.etag).is_empty() {
            return Err(ObjectStoreError::Argument(format!(
                "part {} has no tag",
                part.number
            )));
        }
        last = part.number;
    }
    multiparter.complete_upload(upload, parts).await
}

/// Aborts a multipart upload, discarding its parts. Aborting an unknown or finished upload is not
/// an error.
///
/// # Errors
///
/// [`ObjectStoreError::Unsupported`], [`ObjectStoreError::Argument`], or
/// [`ObjectStoreError::Failed`].
pub async fn abort_upload(
    store: &dyn ObjectStore,
    upload: &Upload,
) -> Result<(), ObjectStoreError> {
    let multiparter = store
        .as_multiparter()
        .ok_or_else(|| unsupported(store, "take multipart uploads"))?;
    check_upload(upload)?;
    multiparter.abort_upload(upload).await
}

/// Aborts every unfinished multipart upload started before `before`, returning how many were
/// aborted.
///
/// # Errors
///
/// [`ObjectStoreError::Unsupported`] or [`ObjectStoreError::Failed`].
pub async fn abort_expired_uploads(
    store: &dyn ObjectStore,
    before: Timestamp,
) -> Result<usize, ObjectStoreError> {
    let multiparter = store
        .as_multiparter()
        .ok_or_else(|| unsupported(store, "take multipart uploads"))?;
    multiparter.abort_uploads_before(before).await
}

// ---------------------------------------------------------------------------
// Internal helpers shared across drivers
// ---------------------------------------------------------------------------

pub(crate) enum CopyError {
    Argument(ObjectStoreError),
    Io(io::Error),
}

/// Copies `reader` to `writer` enforcing exact `exact_size` when `Some` and `max_stream_bytes`
/// always, optionally hashing written bytes with `hasher`.
pub(crate) async fn copy_exact_async<R, W>(
    writer: &mut W,
    reader: &mut R,
    exact_size: Option<u64>,
    max_stream_bytes: u64,
    mut hasher: Option<&mut Sha256>,
) -> Result<u64, CopyError>
where
    R: AsyncRead + Unpin + ?Sized,
    W: AsyncWrite + Unpin + ?Sized,
{
    let limit = match exact_size {
        Some(size) => {
            check_stream_size(size, max_stream_bytes).map_err(CopyError::Argument)?;
            size
        }
        None => max_stream_bytes,
    };

    let mut total: u64 = 0;
    let mut buf = vec![0u8; 64 * 1024];

    loop {
        let n = reader.read(&mut buf).await.map_err(CopyError::Io)?;
        if n == 0 {
            break;
        }
        let n_u64 = u64::try_from(n).unwrap_or(u64::MAX);
        let new_total = total.saturating_add(n_u64);
        if new_total > limit {
            return match exact_size {
                Some(size) => Err(CopyError::Argument(ObjectStoreError::Argument(format!(
                    "the content is longer than the {size} bytes stated"
                )))),
                None => Err(CopyError::Argument(ObjectStoreError::Argument(format!(
                    "content is over the store's stream limit of {max_stream_bytes}"
                )))),
            };
        }
        let chunk = &buf[..n];
        if let Some(ref mut h) = hasher {
            h.update(chunk);
        }
        writer.write_all(chunk).await.map_err(CopyError::Io)?;
        total = new_total;
    }

    if let Some(size) = exact_size
        && total < size
    {
        return Err(CopyError::Argument(ObjectStoreError::Argument(format!(
            "the content is {total} bytes, not the {size} stated"
        ))));
    }

    writer.flush().await.map_err(CopyError::Io)?;
    Ok(total)
}

/// Formats the memory/folder part ETag: first 32 hex chars of SHA-256, in double quotes
/// (contract section 16.1).
pub(crate) fn part_tag(hasher: Sha256) -> String {
    let digest = hasher.finalize();
    format!("\"{}\"", hex::encode(&digest[..16]))
}

/// Generates a 128-bit random lowercase hexadecimal upload ID (32 hex chars).
pub(crate) fn new_upload_id() -> String {
    let bytes: [u8; 16] = rand::random();
    hex::encode(bytes)
}

/// Checks whether `id` has the 32 lowercase hex character shape produced by [`new_upload_id`].
pub(crate) fn is_upload_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Builds an [`ObjectStoreError::UploadNotFound`] naming the store and key.
pub(crate) fn no_upload(store: &str, upload: &Upload) -> ObjectStoreError {
    ObjectStoreError::UploadNotFound(format!(
        "object store '{store}' has no unfinished upload with that id for '{}'",
        printable(&upload.key)
    ))
}

/// Sorts `entries` ascending by key bytes and cuts them to one page of at most `limit` entries.
pub(crate) fn page_of(mut entries: Vec<ListEntry>, limit: usize) -> ListPage {
    entries.sort_by(|a, b| a.key.cmp(&b.key));
    if entries.len() > limit {
        entries.truncate(limit);
        let next = entries.last().map(|e| e.key.clone());
        ListPage { entries, next }
    } else {
        ListPage {
            entries,
            next: None,
        }
    }
}
