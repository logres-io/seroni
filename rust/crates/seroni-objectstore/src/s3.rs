//! The `s3` driver (feature `s3`): values as objects in one bucket, on the AWS SDK for Rust.
//! Credentials and region come from the SDK's default provider chains (environment, shared
//! profile, container or instance role), so nothing secret is configured here.

use std::any::Any;
use std::collections::{BTreeMap, HashMap};
use std::error::Error;
use std::io;
use std::sync::{Arc, PoisonError, RwLock};
use std::time::{Duration, UNIX_EPOCH};

use aws_config::BehaviorVersion;
use aws_sdk_s3::Client;
use aws_sdk_s3::config::{Builder, RequestChecksumCalculation, ResponseChecksumValidation};
use aws_sdk_s3::error::{DisplayErrorContext, ProvideErrorMetadata, SdkError};
use aws_sdk_s3::presigning::{PresignedRequest, PresigningConfig};
use aws_sdk_s3::primitives::ByteStream;
use aws_sdk_s3::types::{CompletedMultipartUpload, CompletedPart};
use jiff::{SignedDuration, Timestamp};
use seroni_core::{BoxFuture, Clock, SystemClock};
use tokio::io::AsyncReadExt;
use url::Url;

use crate::capabilities::{
    BoxAsyncRead, CopyError, DEFAULT_URL_EXPIRY, ListEntry, ListOptions, ListPage, Lister,
    MAX_LIST_LIMIT, MAX_PARTS, Multiparter, ObjectStream, Part, PartUrlOptions, Presigner,
    ReadUrlOptions, SignedUrl, Streamer, Upload, UploadOptions, WriteStreamOptions,
    WriteUrlOptions, check_parts, check_stream_size, copy_exact_async, no_upload,
};
use crate::key::check_key;
use crate::store::{
    ObjectStore, ObjectStoreError, StoredObject, check_content_type, check_put_object,
    content_type_or_default,
};

/// Default part size for a streamed write: 8 MiB, held in memory one part at a time.
const STREAM_PART_BYTES: u64 = 8 * 1024 * 1024;

/// Values as S3 objects.
pub struct S3ObjectStore {
    name: String,
    client: Client,
    bucket: String,
    /// Empty, or the prefix and a `/`.
    prefix: String,
    max_bytes: usize,
    max_stream_bytes: u64,
    upload_cleanup: bool,
    clock: RwLock<Arc<dyn Clock>>,
}

impl S3ObjectStore {
    /// Connects a client and, when `verify_at_startup`, checks the bucket with `HeadBucket`.
    ///
    /// With an `endpoint` (an S3-compatible service such as LocalStack or MinIO) addressing is
    /// path-style, and request and response checksums are used only where required: not every
    /// compatible service accepts the trailer.
    ///
    /// # Errors
    ///
    /// The message of a bucket that cannot be reached.
    pub(crate) async fn open(name: &str, config: &crate::S3Store) -> Result<Self, String> {
        let mut loader = aws_config::defaults(BehaviorVersion::latest());
        if let Some(region) = &config.region {
            loader = loader.region(aws_config::Region::new(region.clone()));
        }
        let mut builder = Builder::from(&loader.load().await);
        if let Some(endpoint) = &config.endpoint {
            builder = builder
                .endpoint_url(endpoint)
                .force_path_style(true)
                .request_checksum_calculation(RequestChecksumCalculation::WhenRequired)
                .response_checksum_validation(ResponseChecksumValidation::WhenRequired);
        }
        let client = Client::from_conf(builder.build());
        if config.verify_at_startup {
            client
                .head_bucket()
                .bucket(&config.bucket)
                .send()
                .await
                .map_err(|e| {
                    format!(
                        "S3 bucket '{}' cannot be reached (it must exist, and the role needs s3:ListBucket; or turn off verify_at_startup): {}",
                        config.bucket,
                        DisplayErrorContext(&e)
                    )
                })?;
        }
        Ok(Self {
            name: name.to_owned(),
            client,
            bucket: config.bucket.clone(),
            prefix: config
                .prefix
                .as_deref()
                .map_or_else(String::new, |p| format!("{p}/")),
            max_bytes: config.max_bytes,
            max_stream_bytes: config.max_stream_bytes,
            upload_cleanup: config.upload_cleanup,
            clock: RwLock::new(Arc::new(SystemClock)),
        })
    }

    pub(crate) fn bind_clock(&self, clock: Arc<dyn Clock>) {
        *self.clock.write().unwrap_or_else(PoisonError::into_inner) = clock;
    }

    fn clock(&self) -> Arc<dyn Clock> {
        Arc::clone(&self.clock.read().unwrap_or_else(PoisonError::into_inner))
    }

    fn full_key(&self, key: &str) -> String {
        format!("{}{key}", self.prefix)
    }

    fn failed(&self, what: &str, key: &str, e: &impl Error) -> ObjectStoreError {
        ObjectStoreError::failed(format!(
            "object store '{}': cannot {what} '{key}': {}",
            self.name,
            DisplayErrorContext(e)
        ))
    }

    fn failed_store(&self, what: &str, e: &impl Error) -> ObjectStoreError {
        ObjectStoreError::failed(format!(
            "object store '{}': cannot {what}: {}",
            self.name,
            DisplayErrorContext(e)
        ))
    }

    fn presign_config(
        &self,
        expires: Duration,
    ) -> Result<(PresigningConfig, Timestamp), ObjectStoreError> {
        let now = self.clock().now();
        let signed_dur = SignedDuration::try_from(expires)
            .map_err(|_| ObjectStoreError::Argument("expiry duration out of range".to_owned()))?;
        let expires_at = now
            .checked_add(signed_dur)
            .map_err(|_| ObjectStoreError::Argument("expiry timestamp out of range".to_owned()))?;
        let secs = u64::try_from(now.as_second()).unwrap_or(0);
        let nanos = u32::try_from(now.subsec_nanosecond()).unwrap_or(0);
        let start = UNIX_EPOCH + Duration::new(secs, nanos);
        let cfg = PresigningConfig::builder()
            .start_time(start)
            .expires_in(expires)
            .build()
            .map_err(|e| ObjectStoreError::failed(format!("presign config error: {e}")))?;
        Ok((cfg, expires_at))
    }

    fn part_size(&self) -> u64 {
        let min_for_limit = self.max_stream_bytes.div_ceil(u64::from(MAX_PARTS));
        STREAM_PART_BYTES.max(min_for_limit)
    }

    async fn read(&self, key: &str) -> Result<Option<StoredObject>, ObjectStoreError> {
        check_key(key)?;
        let response = match self
            .client
            .get_object()
            .bucket(&self.bucket)
            .key(self.full_key(key))
            .send()
            .await
        {
            Ok(r) => r,
            Err(SdkError::ServiceError(e)) if e.err().is_no_such_key() => return Ok(None),
            Err(e) => return Err(self.failed("read", key, &e)),
        };
        if let Some(length) = response.content_length()
            && u64::try_from(length).is_ok_and(|l| l > self.max_bytes as u64)
        {
            return Err(ObjectStoreError::failed(format!(
                "object store '{}': '{key}' is {length} bytes, over the limit of {}",
                self.name, self.max_bytes
            )));
        }
        let content_type =
            content_type_or_default(response.content_type().unwrap_or("")).to_owned();
        let body = response
            .body
            .collect()
            .await
            .map_err(|e| self.failed("read", key, &e))?;
        Ok(Some(StoredObject {
            content: body.to_vec(),
            content_type,
        }))
    }
}

fn is_s3_code<E: ProvideErrorMetadata>(err: &SdkError<E>, code: &str) -> bool {
    matches!(err, SdkError::ServiceError(se) if se.err().code() == Some(code))
}

fn has_signed_content_length(presigned: &PresignedRequest) -> bool {
    if presigned
        .headers()
        .any(|(k, _)| k.eq_ignore_ascii_case("content-length"))
    {
        return true;
    }
    Url::parse(presigned.uri()).ok().is_some_and(|u| {
        u.query_pairs().any(|(k, v)| {
            k == "X-Amz-SignedHeaders"
                && v.split(';')
                    .any(|h| h.eq_ignore_ascii_case("content-length"))
        })
    })
}

async fn read_part_chunk(
    reader: &mut BoxAsyncRead<'_>,
    max_bytes: usize,
) -> Result<(Vec<u8>, bool), io::Error> {
    let mut out = Vec::new();
    let mut scratch = vec![0u8; 64 * 1024];
    while out.len() < max_bytes {
        let want = (max_bytes - out.len()).min(scratch.len());
        let n = reader.read(&mut scratch[..want]).await?;
        if n == 0 {
            return Ok((out, true));
        }
        out.extend_from_slice(&scratch[..n]);
    }
    Ok((out, false))
}

impl ObjectStore for S3ObjectStore {
    fn name(&self) -> &str {
        &self.name
    }

    fn put_object<'a>(
        &'a self,
        key: &'a str,
        content: &'a [u8],
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        Box::pin(async move {
            check_put_object(key, content, content_type, self.max_bytes)?;
            let ct = content_type_or_default(content_type);
            self.client
                .put_object()
                .bucket(&self.bucket)
                .key(self.full_key(key))
                .content_type(ct)
                .body(ByteStream::from(content.to_vec()))
                .send()
                .await
                .map_err(|e| self.failed("write", key, &e))?;
            Ok(())
        })
    }

    fn get_object<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<StoredObject>, ObjectStoreError>> {
        Box::pin(self.read(key))
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        Box::pin(async move {
            check_key(key)?;
            self.client
                .delete_object()
                .bucket(&self.bucket)
                .key(self.full_key(key))
                .send()
                .await
                .map_err(|e| self.failed("delete", key, &e))?;
            Ok(())
        })
    }

    fn as_presigner(&self) -> Option<&dyn Presigner> {
        Some(self)
    }

    fn as_streamer(&self) -> Option<&dyn Streamer> {
        Some(self)
    }

    fn as_lister(&self) -> Option<&dyn Lister> {
        Some(self)
    }

    fn as_multiparter(&self) -> Option<&dyn Multiparter> {
        Some(self)
    }

    fn as_any(&self) -> Option<&dyn Any> {
        Some(self)
    }
}

impl Presigner for S3ObjectStore {
    fn presign_read<'a>(
        &'a self,
        key: &'a str,
        options: ReadUrlOptions,
    ) -> BoxFuture<'a, Result<SignedUrl, ObjectStoreError>> {
        Box::pin(async move {
            check_key(key)?;
            let expires = options.expires.unwrap_or(DEFAULT_URL_EXPIRY);
            let (cfg, expires_at) = self.presign_config(expires)?;
            let mut req = self
                .client
                .get_object()
                .bucket(&self.bucket)
                .key(self.full_key(key));
            if let Some(dl) = options.download_as.filter(|s| !s.is_empty()) {
                req = req.response_content_disposition(format!("attachment; filename=\"{dl}\""));
            }
            let presigned = req
                .presigned(cfg)
                .await
                .map_err(|e| self.failed("sign a URL for", key, &e))?;
            Ok(SignedUrl {
                method: presigned.method().to_owned(),
                url: presigned.uri().to_owned(),
                headers: BTreeMap::new(),
                expires_at,
            })
        })
    }

    fn presign_write<'a>(
        &'a self,
        key: &'a str,
        options: WriteUrlOptions,
    ) -> BoxFuture<'a, Result<SignedUrl, ObjectStoreError>> {
        Box::pin(async move {
            check_key(key)?;
            check_stream_size(options.size, self.max_stream_bytes)?;
            let size_i64 = i64::try_from(options.size).map_err(|_| {
                ObjectStoreError::Argument("write URL size exceeds i64::MAX".to_owned())
            })?;
            let expires = options.expires.unwrap_or(DEFAULT_URL_EXPIRY);
            let (cfg, expires_at) = self.presign_config(expires)?;
            let ct = content_type_or_default(&options.content_type).to_owned();
            let presigned = self
                .client
                .put_object()
                .bucket(&self.bucket)
                .key(self.full_key(key))
                .content_type(&ct)
                .content_length(size_i64)
                .presigned(cfg)
                .await
                .map_err(|e| self.failed("sign a URL for", key, &e))?;
            if !has_signed_content_length(&presigned) {
                return Err(ObjectStoreError::failed(format!(
                    "object store '{}': cannot sign a URL for '{key}': the SDK did not sign the content length",
                    self.name
                )));
            }
            let mut headers = BTreeMap::new();
            headers.insert("Content-Type".to_owned(), ct);
            Ok(SignedUrl {
                method: presigned.method().to_owned(),
                url: presigned.uri().to_owned(),
                headers,
                expires_at,
            })
        })
    }
}

impl Streamer for S3ObjectStore {
    fn open_stream<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<ObjectStream>, ObjectStoreError>> {
        Box::pin(async move {
            check_key(key)?;
            let response = match self
                .client
                .get_object()
                .bucket(&self.bucket)
                .key(self.full_key(key))
                .send()
                .await
            {
                Ok(r) => r,
                Err(SdkError::ServiceError(e)) if e.err().is_no_such_key() => return Ok(None),
                Err(e) => return Err(self.failed("read", key, &e)),
            };
            let size = response
                .content_length()
                .and_then(|l| u64::try_from(l).ok());
            let content_type =
                content_type_or_default(response.content_type().unwrap_or("")).to_owned();
            Ok(Some(ObjectStream {
                body: Box::pin(response.body.into_async_read()),
                size,
                content_type,
            }))
        })
    }

    fn write_stream<'a>(
        &'a self,
        key: &'a str,
        mut reader: BoxAsyncRead<'a>,
        options: WriteStreamOptions,
    ) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        Box::pin(async move {
            check_key(key)?;
            check_content_type(&options.content_type)?;
            let limit = match options.size {
                Some(size) => {
                    check_stream_size(size, self.max_stream_bytes)?;
                    size
                }
                None => self.max_stream_bytes,
            };
            let ct = content_type_or_default(&options.content_type).to_owned();
            let part_size = usize::try_from(self.part_size()).unwrap_or(usize::MAX);

            let check_bounds = |total: u64, ended: bool| -> Result<(), ObjectStoreError> {
                if total > limit {
                    return match options.size {
                        Some(stated) => Err(ObjectStoreError::Argument(format!(
                            "the content is longer than the {stated} bytes stated"
                        ))),
                        None => check_stream_size(total, limit),
                    };
                }
                if ended
                    && let Some(stated) = options.size
                    && total < stated
                {
                    return Err(ObjectStoreError::Argument(format!(
                        "the content is {total} bytes, not the {stated} stated"
                    )));
                }
                Ok(())
            };

            let read_cap =
                usize::try_from(limit.saturating_add(1).min(part_size as u64)).unwrap_or(part_size);
            let (first, mut ended) = read_part_chunk(&mut reader, read_cap)
                .await
                .map_err(|e| self.failed("write", key, &e))?;
            let mut total = u64::try_from(first.len()).unwrap_or(u64::MAX);
            check_bounds(total, ended)?;

            // If we filled read_cap == limit + 1, total > limit would already have returned Err.
            // If read_cap == limit (and part_size > limit), probe one byte to detect excess.
            if !ended && total == limit {
                let mut probe = [0u8; 1];
                let extra = reader
                    .read(&mut probe)
                    .await
                    .map_err(|e| self.failed("write", key, &e))?;
                if extra > 0 {
                    check_bounds(total.saturating_add(1), false)?;
                }
                ended = true;
            }

            if ended {
                self.client
                    .put_object()
                    .bucket(&self.bucket)
                    .key(self.full_key(key))
                    .content_type(&ct)
                    .body(ByteStream::from(first))
                    .send()
                    .await
                    .map_err(|e| self.failed("write", key, &e))?;
                return Ok(());
            }

            let upload = self
                .start_upload(
                    key,
                    UploadOptions {
                        content_type: ct.clone(),
                    },
                )
                .await?;

            let mut completed_parts: Vec<CompletedPart> = Vec::new();
            let mut current = first;
            let mut part_num: i32 = 1;

            let upload_result: Result<(), ObjectStoreError> = async {
                loop {
                    let out = self
                        .client
                        .upload_part()
                        .bucket(&self.bucket)
                        .key(self.full_key(key))
                        .upload_id(&upload.id)
                        .part_number(part_num)
                        .body(ByteStream::from(current))
                        .send()
                        .await
                        .map_err(|e| self.failed("write", key, &e))?;
                    completed_parts.push(
                        CompletedPart::builder()
                            .part_number(part_num)
                            .set_e_tag(out.e_tag().map(str::to_owned))
                            .build(),
                    );
                    if ended {
                        break;
                    }
                    let remaining_plus_one = limit.saturating_sub(total).saturating_add(1);
                    let next_cap = usize::try_from(remaining_plus_one.min(part_size as u64))
                        .unwrap_or(part_size);
                    let (next_buf, next_ended) = read_part_chunk(&mut reader, next_cap)
                        .await
                        .map_err(|e| self.failed("write", key, &e))?;
                    total = total.saturating_add(u64::try_from(next_buf.len()).unwrap_or(u64::MAX));
                    ended = next_ended;
                    check_bounds(total, ended)?;
                    if next_buf.is_empty() {
                        break;
                    }
                    current = next_buf;
                    part_num += 1;
                }

                self.client
                    .complete_multipart_upload()
                    .bucket(&self.bucket)
                    .key(self.full_key(key))
                    .upload_id(&upload.id)
                    .multipart_upload(
                        CompletedMultipartUpload::builder()
                            .set_parts(Some(completed_parts))
                            .build(),
                    )
                    .send()
                    .await
                    .map_err(|e| self.failed("write", key, &e))?;
                Ok(())
            }
            .await;

            if let Err(err) = upload_result {
                if let Err(abort_err) = self.abort_upload(&upload).await {
                    tracing::debug!(error = %abort_err, "cannot abort failed streamed multipart upload");
                }
                return Err(err);
            }
            Ok(())
        })
    }
}

impl Lister for S3ObjectStore {
    fn list_page<'a>(
        &'a self,
        options: ListOptions,
    ) -> BoxFuture<'a, Result<ListPage, ObjectStoreError>> {
        Box::pin(async move {
            let limit = options.limit.unwrap_or(MAX_LIST_LIMIT);
            let max_keys = i32::try_from(limit).unwrap_or(1_000);
            let mut entries = Vec::new();
            let mut after = options.after;

            loop {
                let mut req = self
                    .client
                    .list_objects_v2()
                    .bucket(&self.bucket)
                    .prefix(format!("{}{}", self.prefix, options.prefix))
                    .max_keys(max_keys);
                if !after.is_empty() {
                    req = req.start_after(self.full_key(&after));
                }
                let out = req
                    .send()
                    .await
                    .map_err(|e| self.failed_store("list", &e))?;
                let contents = out.contents();
                for obj in contents {
                    let raw = obj.key().unwrap_or("");
                    let stripped = raw.strip_prefix(&self.prefix).unwrap_or(raw);
                    after = stripped.to_owned();
                    if check_key(stripped).is_err() {
                        continue;
                    }
                    let size = obj.size().and_then(|s| u64::try_from(s).ok()).unwrap_or(0);
                    entries.push(ListEntry {
                        key: stripped.to_owned(),
                        size,
                    });
                }
                let more = out.is_truncated() == Some(true) && !contents.is_empty();
                if !entries.is_empty() || !more {
                    let next = if more {
                        entries.last().map(|e| e.key.clone())
                    } else {
                        None
                    };
                    return Ok(ListPage { entries, next });
                }
            }
        })
    }
}

impl Multiparter for S3ObjectStore {
    fn start_upload<'a>(
        &'a self,
        key: &'a str,
        options: UploadOptions,
    ) -> BoxFuture<'a, Result<Upload, ObjectStoreError>> {
        Box::pin(async move {
            check_key(key)?;
            let ct = content_type_or_default(&options.content_type);
            let out = self
                .client
                .create_multipart_upload()
                .bucket(&self.bucket)
                .key(self.full_key(key))
                .content_type(ct)
                .send()
                .await
                .map_err(|e| self.failed("start an upload to", key, &e))?;
            let id = out.upload_id().unwrap_or("").to_owned();
            if id.is_empty() {
                return Err(ObjectStoreError::failed(format!(
                    "object store '{}': cannot start an upload to '{key}': S3 answered without an upload id",
                    self.name
                )));
            }
            Ok(Upload {
                key: key.to_owned(),
                id,
            })
        })
    }

    fn presign_part<'a>(
        &'a self,
        upload: &'a Upload,
        part_number: u32,
        options: PartUrlOptions,
    ) -> BoxFuture<'a, Result<SignedUrl, ObjectStoreError>> {
        Box::pin(async move {
            check_key(&upload.key)?;
            check_stream_size(options.size, self.max_stream_bytes)?;
            let size_i64 = i64::try_from(options.size).map_err(|_| {
                ObjectStoreError::Argument("part URL size exceeds i64::MAX".to_owned())
            })?;
            let part_i32 = i32::try_from(part_number)
                .map_err(|_| ObjectStoreError::Argument("part number out of range".to_owned()))?;
            let expires = options.expires.unwrap_or(DEFAULT_URL_EXPIRY);
            let (cfg, expires_at) = self.presign_config(expires)?;
            let presigned = self
                .client
                .upload_part()
                .bucket(&self.bucket)
                .key(self.full_key(&upload.key))
                .upload_id(&upload.id)
                .part_number(part_i32)
                .content_length(size_i64)
                .presigned(cfg)
                .await
                .map_err(|e| self.failed("sign a URL for a part of", &upload.key, &e))?;
            if !has_signed_content_length(&presigned) {
                return Err(ObjectStoreError::failed(format!(
                    "object store '{}': cannot sign a URL for a part of '{}': the SDK did not sign the content length",
                    self.name, upload.key
                )));
            }
            Ok(SignedUrl {
                method: presigned.method().to_owned(),
                url: presigned.uri().to_owned(),
                headers: BTreeMap::new(),
                expires_at,
            })
        })
    }

    fn write_part<'a>(
        &'a self,
        upload: &'a Upload,
        part_number: u32,
        mut reader: BoxAsyncRead<'a>,
        size: u64,
    ) -> BoxFuture<'a, Result<Part, ObjectStoreError>> {
        Box::pin(async move {
            check_key(&upload.key)?;
            check_stream_size(size, self.max_stream_bytes)?;
            let size_i64 = i64::try_from(size)
                .map_err(|_| ObjectStoreError::Argument("part size exceeds i64::MAX".to_owned()))?;
            let part_i32 = i32::try_from(part_number)
                .map_err(|_| ObjectStoreError::Argument("part number out of range".to_owned()))?;
            let mut buf = Vec::new();
            copy_exact_async(
                &mut buf,
                &mut reader,
                Some(size),
                self.max_stream_bytes,
                None,
            )
            .await
            .map_err(|e| match e {
                CopyError::Argument(arg) => arg,
                CopyError::Io(io_err) => self.failed("write a part of", &upload.key, &io_err),
            })?;
            let out = self
                .client
                .upload_part()
                .bucket(&self.bucket)
                .key(self.full_key(&upload.key))
                .upload_id(&upload.id)
                .part_number(part_i32)
                .content_length(size_i64)
                .body(ByteStream::from(buf))
                .send()
                .await
                .map_err(|e| {
                    if is_s3_code(&e, "NoSuchUpload") {
                        no_upload(&self.name, upload)
                    } else {
                        self.failed("write a part of", &upload.key, &e)
                    }
                })?;
            Ok(Part {
                number: part_number,
                etag: out.e_tag().unwrap_or("").to_owned(),
            })
        })
    }

    fn complete_upload<'a>(
        &'a self,
        upload: &'a Upload,
        parts: &'a [Part],
    ) -> BoxFuture<'a, Result<u64, ObjectStoreError>> {
        Box::pin(async move {
            check_key(&upload.key)?;
            let mut stored: HashMap<u32, (u64, String)> = HashMap::new();
            let mut marker: Option<String> = None;
            loop {
                let mut req = self
                    .client
                    .list_parts()
                    .bucket(&self.bucket)
                    .key(self.full_key(&upload.key))
                    .upload_id(&upload.id);
                if let Some(ref m) = marker {
                    req = req.part_number_marker(m);
                }
                let out = req.send().await.map_err(|e| {
                    if is_s3_code(&e, "NoSuchUpload") {
                        no_upload(&self.name, upload)
                    } else {
                        self.failed("complete the upload of", &upload.key, &e)
                    }
                })?;
                let page_parts = out.parts();
                for p in page_parts {
                    if let Some(num) = p.part_number().and_then(|n| u32::try_from(n).ok()) {
                        let size = p.size().and_then(|s| u64::try_from(s).ok()).unwrap_or(0);
                        let tag = p.e_tag().unwrap_or("").to_owned();
                        stored.insert(num, (size, tag));
                    }
                }
                if out.is_truncated() != Some(true) || page_parts.is_empty() {
                    break;
                }
                marker = out.next_part_number_marker().map(str::to_owned);
            }

            let total = check_parts(parts, |n| stored.get(&n).cloned())?;
            if let Err(e) = check_stream_size(total, self.max_stream_bytes) {
                if let Err(abort_err) = self.abort_upload(upload).await {
                    tracing::debug!(error = %abort_err, "cannot abort oversized S3 upload");
                }
                return Err(e);
            }

            let mut done = Vec::with_capacity(parts.len());
            for p in parts {
                let part_i32 = i32::try_from(p.number).map_err(|_| {
                    ObjectStoreError::Argument("part number out of range".to_owned())
                })?;
                let etag = stored
                    .get(&p.number)
                    .map(|(_, t)| t.clone())
                    .unwrap_or_else(|| p.etag.clone());
                done.push(
                    CompletedPart::builder()
                        .part_number(part_i32)
                        .e_tag(etag)
                        .build(),
                );
            }

            match self
                .client
                .complete_multipart_upload()
                .bucket(&self.bucket)
                .key(self.full_key(&upload.key))
                .upload_id(&upload.id)
                .multipart_upload(
                    CompletedMultipartUpload::builder()
                        .set_parts(Some(done))
                        .build(),
                )
                .send()
                .await
            {
                Ok(_) => Ok(total),
                Err(e) if is_s3_code(&e, "NoSuchUpload") => Err(no_upload(&self.name, upload)),
                Err(e)
                    if is_s3_code(&e, "EntityTooSmall")
                        || is_s3_code(&e, "InvalidPart")
                        || is_s3_code(&e, "InvalidPartOrder") =>
                {
                    Err(ObjectStoreError::Argument(format!(
                        "S3 refused the parts of the upload of '{}': {}",
                        upload.key,
                        DisplayErrorContext(&e)
                    )))
                }
                Err(e) => Err(self.failed("complete the upload of", &upload.key, &e)),
            }
        })
    }

    fn abort_upload<'a>(
        &'a self,
        upload: &'a Upload,
    ) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        Box::pin(async move {
            check_key(&upload.key)?;
            match self
                .client
                .abort_multipart_upload()
                .bucket(&self.bucket)
                .key(self.full_key(&upload.key))
                .upload_id(&upload.id)
                .send()
                .await
            {
                Ok(_) => Ok(()),
                Err(e) if is_s3_code(&e, "NoSuchUpload") => Ok(()),
                Err(e) => Err(self.failed("abort the upload of", &upload.key, &e)),
            }
        })
    }

    fn abort_uploads_before<'a>(
        &'a self,
        before: Timestamp,
    ) -> BoxFuture<'a, Result<usize, ObjectStoreError>> {
        Box::pin(async move {
            let mut aborted = 0usize;
            let mut key_marker: Option<String> = None;
            let mut id_marker: Option<String> = None;

            loop {
                let mut req = self.client.list_multipart_uploads().bucket(&self.bucket);
                if !self.prefix.is_empty() {
                    req = req.prefix(&self.prefix);
                }
                if let Some(ref km) = key_marker {
                    req = req.key_marker(km);
                }
                if let Some(ref im) = id_marker {
                    req = req.upload_id_marker(im);
                }
                let out = req
                    .send()
                    .await
                    .map_err(|e| self.failed_store("list the unfinished uploads", &e))?;
                let uploads = out.uploads();
                for u in uploads {
                    let Some(init) = u.initiated() else {
                        continue;
                    };
                    let Ok(nanos) = i32::try_from(init.subsec_nanos()) else {
                        continue;
                    };
                    let Ok(ts) = Timestamp::new(init.secs(), nanos) else {
                        continue;
                    };
                    if ts >= before {
                        continue;
                    }
                    let (Some(k), Some(uid)) = (u.key(), u.upload_id()) else {
                        continue;
                    };
                    match self
                        .client
                        .abort_multipart_upload()
                        .bucket(&self.bucket)
                        .key(k)
                        .upload_id(uid)
                        .send()
                        .await
                    {
                        Ok(_) => aborted += 1,
                        Err(e) if is_s3_code(&e, "NoSuchUpload") => aborted += 1,
                        Err(e) => {
                            return Err(self.failed_store("abort an unfinished upload", &e));
                        }
                    }
                }
                if out.is_truncated() != Some(true) || uploads.is_empty() {
                    return Ok(aborted);
                }
                key_marker = out.next_key_marker().map(str::to_owned);
                id_marker = out.next_upload_id_marker().map(str::to_owned);
            }
        })
    }

    fn cleans_uploads(&self) -> bool {
        self.upload_cleanup
    }
}
