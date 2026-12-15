//! The `memory` driver: values in this process, lost when it stops. For tests and throwaway use.

use std::any::Any;
use std::collections::HashMap;
use std::io::Cursor;
use std::sync::{Arc, Mutex, PoisonError, RwLock};

use jiff::Timestamp;
use seroni_core::{BoxFuture, Clock, SystemClock};
use sha2::{Digest, Sha256};

use crate::capabilities::{
    BoxAsyncRead, CopyError, ListEntry, ListOptions, ListPage, Lister, MAX_LIST_LIMIT, Multiparter,
    ObjectStream, Part, PartUrlOptions, Presigner, ReadUrlOptions, SignedUrl, Streamer, Upload,
    UploadOptions, WriteStreamOptions, WriteUrlOptions, check_parts, check_stream_size,
    copy_exact_async, new_upload_id, no_upload, page_of, part_tag,
};
use crate::key::check_key;
use crate::signed_url::UrlSigner;
use crate::store::{
    ObjectStore, ObjectStoreError, StoredObject, check_content_type, check_put_object,
    content_type_or_default,
};

struct MemoryUpload {
    key: String,
    content_type: String,
    started: Timestamp,
    parts: HashMap<u32, MemoryPart>,
}

struct MemoryPart {
    data: Vec<u8>,
    tag: String,
}

/// Values in a map. Stored and returned buffers are copies.
pub struct MemoryObjectStore {
    name: String,
    max_bytes: usize,
    max_stream_bytes: u64,
    clock: RwLock<Arc<dyn Clock>>,
    signer: RwLock<Option<Arc<UrlSigner>>>,
    values: Mutex<HashMap<String, StoredObject>>,
    uploads: Mutex<HashMap<String, MemoryUpload>>,
}

impl MemoryObjectStore {
    /// An empty store with a whole-value size limit (`max_stream_bytes` defaults to `max_bytes`).
    #[must_use]
    pub fn new(name: impl Into<String>, max_bytes: usize) -> Self {
        let max_stream_bytes = u64::try_from(max_bytes).unwrap_or(u64::MAX);
        Self {
            name: name.into(),
            max_bytes,
            max_stream_bytes,
            clock: RwLock::new(Arc::new(SystemClock)),
            signer: RwLock::new(None),
            values: Mutex::default(),
            uploads: Mutex::default(),
        }
    }

    /// Sets the stream / write-URL / multipart size limit.
    #[must_use]
    pub const fn with_max_stream_bytes(mut self, max_stream_bytes: u64) -> Self {
        self.max_stream_bytes = max_stream_bytes;
        self
    }

    /// Sets the wall clock used for upload timestamps.
    #[must_use]
    pub fn with_clock(self, clock: Arc<dyn Clock>) -> Self {
        *self.clock.write().unwrap_or_else(PoisonError::into_inner) = clock;
        self
    }

    pub(crate) fn bind_runtime(&self, clock: Arc<dyn Clock>, signer: Arc<UrlSigner>) {
        *self.clock.write().unwrap_or_else(PoisonError::into_inner) = clock;
        *self.signer.write().unwrap_or_else(PoisonError::into_inner) = Some(signer);
    }

    pub(crate) const fn stream_limit(&self) -> u64 {
        self.max_stream_bytes
    }

    fn clock(&self) -> Arc<dyn Clock> {
        Arc::clone(&self.clock.read().unwrap_or_else(PoisonError::into_inner))
    }

    fn signer(&self) -> Result<Arc<UrlSigner>, ObjectStoreError> {
        self.signer
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
            .ok_or_else(|| {
                ObjectStoreError::Unsupported(format!(
                    "object store '{}' cannot sign URLs: object-stores.signed-urls.public-base-url is not set, and the signed routes must be mounted",
                    self.name
                ))
            })
    }

    fn with_values<T>(&self, f: impl FnOnce(&mut HashMap<String, StoredObject>) -> T) -> T {
        f(&mut self.values.lock().unwrap_or_else(PoisonError::into_inner))
    }

    fn with_uploads<T>(&self, f: impl FnOnce(&mut HashMap<String, MemoryUpload>) -> T) -> T {
        f(&mut self.uploads.lock().unwrap_or_else(PoisonError::into_inner))
    }

    fn has_upload(&self, upload: &Upload) -> Result<(), ObjectStoreError> {
        self.with_uploads(|uploads| {
            uploads
                .get(&upload.id)
                .filter(|u| u.key == upload.key)
                .map(|_| ())
                .ok_or_else(|| no_upload(&self.name, upload))
        })
    }
}

impl ObjectStore for MemoryObjectStore {
    fn name(&self) -> &str {
        &self.name
    }

    fn put_object<'a>(
        &'a self,
        key: &'a str,
        content: &'a [u8],
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        let r = check_put_object(key, content, content_type, self.max_bytes).map(|()| {
            let ct = content_type_or_default(content_type).to_owned();
            self.with_values(|m| {
                m.insert(
                    key.to_owned(),
                    StoredObject {
                        content: content.to_vec(),
                        content_type: ct,
                    },
                );
            });
        });
        Box::pin(async move { r })
    }

    fn get_object<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<StoredObject>, ObjectStoreError>> {
        let r = check_key(key).and_then(|_| {
            let found = self.with_values(|m| m.get(key).cloned());
            match found {
                None => Ok(None),
                Some(obj) if obj.content.len() > self.max_bytes => {
                    Err(ObjectStoreError::failed(format!(
                        "object store '{}': '{key}' is {} bytes, over the limit of {}",
                        self.name,
                        obj.content.len(),
                        self.max_bytes
                    )))
                }
                Some(obj) => Ok(Some(obj)),
            }
        });
        Box::pin(async move { r })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        let r = check_key(key).map(|_| {
            self.with_values(|m| m.remove(key));
        });
        Box::pin(async move { r })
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

impl Presigner for MemoryObjectStore {
    fn presign_read<'a>(
        &'a self,
        key: &'a str,
        options: ReadUrlOptions,
    ) -> BoxFuture<'a, Result<SignedUrl, ObjectStoreError>> {
        Box::pin(async move {
            let signer = self.signer()?;
            signer.read(&self.name, key, &options)
        })
    }

    fn presign_write<'a>(
        &'a self,
        key: &'a str,
        options: WriteUrlOptions,
    ) -> BoxFuture<'a, Result<SignedUrl, ObjectStoreError>> {
        Box::pin(async move {
            check_stream_size(options.size, self.max_stream_bytes)?;
            let signer = self.signer()?;
            signer.write(&self.name, key, &options)
        })
    }
}

impl Streamer for MemoryObjectStore {
    fn open_stream<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<ObjectStream>, ObjectStoreError>> {
        let r = check_key(key).map(|_| {
            self.with_values(|m| {
                m.get(key).map(|obj| {
                    let size = u64::try_from(obj.content.len()).unwrap_or(u64::MAX);
                    ObjectStream {
                        body: Box::pin(Cursor::new(obj.content.clone())),
                        size: Some(size),
                        content_type: obj.content_type.clone(),
                    }
                })
            })
        });
        Box::pin(async move { r })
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
            let mut buf = Vec::new();
            copy_exact_async(
                &mut buf,
                &mut reader,
                options.size,
                self.max_stream_bytes,
                None,
            )
            .await
            .map_err(|e| match e {
                CopyError::Argument(arg) => arg,
                CopyError::Io(io_err) => ObjectStoreError::failed_by(
                    format!("object store '{}': cannot write '{key}'", self.name),
                    io_err,
                ),
            })?;
            let ct = content_type_or_default(&options.content_type).to_owned();
            self.with_values(|m| {
                m.insert(
                    key.to_owned(),
                    StoredObject {
                        content: buf,
                        content_type: ct,
                    },
                );
            });
            Ok(())
        })
    }
}

impl Lister for MemoryObjectStore {
    fn list_page<'a>(
        &'a self,
        options: ListOptions,
    ) -> BoxFuture<'a, Result<ListPage, ObjectStoreError>> {
        let limit = options.limit.unwrap_or(MAX_LIST_LIMIT);
        let page = self.with_values(|m| {
            let entries: Vec<ListEntry> = m
                .iter()
                .filter(|(k, _)| {
                    k.starts_with(&options.prefix) && k.as_str() > options.after.as_str()
                })
                .map(|(k, v)| ListEntry {
                    key: k.clone(),
                    size: u64::try_from(v.content.len()).unwrap_or(u64::MAX),
                })
                .collect();
            page_of(entries, limit)
        });
        Box::pin(async move { Ok(page) })
    }
}

impl Multiparter for MemoryObjectStore {
    fn start_upload<'a>(
        &'a self,
        key: &'a str,
        options: UploadOptions,
    ) -> BoxFuture<'a, Result<Upload, ObjectStoreError>> {
        let r = check_key(key).map(|_| {
            let id = new_upload_id();
            let started = self.clock().now();
            let ct = content_type_or_default(&options.content_type).to_owned();
            self.with_uploads(|uploads| {
                uploads.insert(
                    id.clone(),
                    MemoryUpload {
                        key: key.to_owned(),
                        content_type: ct,
                        started,
                        parts: HashMap::new(),
                    },
                );
            });
            Upload {
                key: key.to_owned(),
                id,
            }
        });
        Box::pin(async move { r })
    }

    fn presign_part<'a>(
        &'a self,
        upload: &'a Upload,
        part_number: u32,
        options: PartUrlOptions,
    ) -> BoxFuture<'a, Result<SignedUrl, ObjectStoreError>> {
        Box::pin(async move {
            check_stream_size(options.size, self.max_stream_bytes)?;
            self.has_upload(upload)?;
            let signer = self.signer()?;
            signer.part(&self.name, upload, part_number, &options)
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
            self.has_upload(upload)?;
            let mut buf = Vec::new();
            let mut hasher = Sha256::new();
            copy_exact_async(
                &mut buf,
                &mut reader,
                Some(size),
                self.max_stream_bytes,
                Some(&mut hasher),
            )
            .await
            .map_err(|e| match e {
                CopyError::Argument(arg) => arg,
                CopyError::Io(io_err) => ObjectStoreError::failed_by(
                    format!(
                        "object store '{}': cannot write a part of '{}'",
                        self.name, upload.key
                    ),
                    io_err,
                ),
            })?;
            let tag = part_tag(hasher);
            self.with_uploads(|uploads| {
                let Some(u) = uploads.get_mut(&upload.id).filter(|u| u.key == upload.key) else {
                    return Err(no_upload(&self.name, upload));
                };
                u.parts.insert(
                    part_number,
                    MemoryPart {
                        data: buf,
                        tag: tag.clone(),
                    },
                );
                Ok(Part {
                    number: part_number,
                    etag: tag,
                })
            })
        })
    }

    fn complete_upload<'a>(
        &'a self,
        upload: &'a Upload,
        parts: &'a [Part],
    ) -> BoxFuture<'a, Result<u64, ObjectStoreError>> {
        let r = (|| {
            let (total, key, content_type, content) = self.with_uploads(|uploads| {
                let Some(u) = uploads.get(&upload.id).filter(|u| u.key == upload.key) else {
                    return Err(no_upload(&self.name, upload));
                };
                let total = check_parts(parts, |n| {
                    u.parts.get(&n).map(|p| {
                        (
                            u64::try_from(p.data.len()).unwrap_or(u64::MAX),
                            p.tag.clone(),
                        )
                    })
                })?;
                if let Err(e) = check_stream_size(total, self.max_stream_bytes) {
                    uploads.remove(&upload.id);
                    return Err(e);
                }
                let cap = usize::try_from(total).unwrap_or(0);
                let mut content = Vec::with_capacity(cap);
                for p in parts {
                    if let Some(part) = u.parts.get(&p.number) {
                        content.extend_from_slice(&part.data);
                    }
                }
                let key = u.key.clone();
                let content_type = u.content_type.clone();
                uploads.remove(&upload.id);
                Ok((total, key, content_type, content))
            })?;
            self.with_values(|values| {
                values.insert(
                    key,
                    StoredObject {
                        content,
                        content_type,
                    },
                );
            });
            Ok(total)
        })();
        Box::pin(async move { r })
    }

    fn abort_upload<'a>(
        &'a self,
        upload: &'a Upload,
    ) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        self.with_uploads(|uploads| {
            if uploads.get(&upload.id).is_some_and(|u| u.key == upload.key) {
                uploads.remove(&upload.id);
            }
        });
        Box::pin(async { Ok(()) })
    }

    fn abort_uploads_before<'a>(
        &'a self,
        before: Timestamp,
    ) -> BoxFuture<'a, Result<usize, ObjectStoreError>> {
        let count = self.with_uploads(|uploads| {
            let before_len = uploads.len();
            uploads.retain(|_, u| u.started >= before);
            before_len.saturating_sub(uploads.len())
        });
        Box::pin(async move { Ok(count) })
    }
}
