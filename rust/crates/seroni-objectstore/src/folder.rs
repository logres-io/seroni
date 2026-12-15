//! The `folder` driver: a file per value under one folder, a key's `/` being folders. A put writes
//! a hidden temporary file beside the target and renames it into place, so a reader sees the old
//! value or the new one. A non-default content type is stored beside the value in
//! `.<name>.content-type`. Keys cannot start a segment with a dot (see [`crate::check_key`]), so
//! temporary, metadata, and `.uploads/` files never collide with a key and a key cannot leave the
//! folder.

use std::any::Any;
use std::collections::HashMap;
use std::error::Error;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::{Arc, PoisonError, RwLock};

use jiff::Timestamp;
use seroni_core::{BoxFuture, Clock, SystemClock};
use sha2::{Digest, Sha256};
use tokio::fs::{self, File, OpenOptions};
use tokio::io::{AsyncWriteExt, copy as async_copy};

use crate::capabilities::{
    BoxAsyncRead, CopyError, DEFAULT_MAX_STREAM_BYTES, ListEntry, ListOptions, ListPage, Lister,
    MAX_LIST_LIMIT, Multiparter, ObjectStream, Part, PartUrlOptions, Presigner, ReadUrlOptions,
    SignedUrl, Streamer, Upload, UploadOptions, WriteStreamOptions, WriteUrlOptions, check_parts,
    check_stream_size, copy_exact_async, is_upload_id, new_upload_id, no_upload, page_of, part_tag,
};
use crate::key::check_key;
use crate::signed_url::UrlSigner;
use crate::store::{
    DEFAULT_CONTENT_TYPE, MAX_CONTENT_TYPE_LENGTH, ObjectStore, ObjectStoreError, StoredObject,
    check_content_type, check_put_object, content_type_or_default,
};

const UPLOADS_DIR: &str = ".uploads";

struct FolderUpload {
    key: String,
    content_type: String,
    started: Timestamp,
}

/// Values as files. Build it with [`crate::FolderStore`], which applies the environment guard.
pub struct FolderObjectStore {
    name: String,
    /// The folder's real path (symbolic links resolved).
    root: PathBuf,
    max_bytes: usize,
    max_stream_bytes: u64,
    clock: RwLock<Arc<dyn Clock>>,
    signer: RwLock<Option<Arc<UrlSigner>>>,
}

impl FolderObjectStore {
    /// A store over `root`, which must be a real path (the result of `canonicalize`).
    /// `max_stream_bytes` defaults to [`DEFAULT_MAX_STREAM_BYTES`] (5 GiB).
    #[must_use]
    pub fn new(name: impl Into<String>, root: PathBuf, max_bytes: usize) -> Self {
        Self {
            name: name.into(),
            root,
            max_bytes,
            max_stream_bytes: DEFAULT_MAX_STREAM_BYTES,
            clock: RwLock::new(Arc::new(SystemClock)),
            signer: RwLock::new(None),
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

    /// Every key is checked, so the path is under the root and always has a parent folder.
    fn target(&self, key: &str) -> Result<(PathBuf, PathBuf), ObjectStoreError> {
        check_key(key)?;
        let target = self.root.join(key);
        let dir = target.parent().unwrap_or(&self.root).to_path_buf();
        Ok((target, dir))
    }

    fn type_file(target: &Path) -> PathBuf {
        let name = target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        target.with_file_name(format!(".{name}.content-type"))
    }

    fn upload_dir(&self, id: &str) -> PathBuf {
        self.root.join(UPLOADS_DIR).join(id)
    }

    fn part_file(&self, id: &str, number: u32) -> PathBuf {
        self.upload_dir(id).join(number.to_string())
    }

    fn part_tag_file(&self, id: &str, number: u32) -> PathBuf {
        self.upload_dir(id).join(format!("{number}.tag"))
    }

    fn failed(
        &self,
        what: &str,
        key: &str,
        e: impl Error + Send + Sync + 'static,
    ) -> ObjectStoreError {
        ObjectStoreError::failed_by(
            format!("object store '{}': cannot {what} '{key}'", self.name),
            e,
        )
    }

    /// A folder reached through a symbolic link could lead outside the store, so it is refused.
    async fn refuse_links(&self, dir: &Path) -> Result<(), ObjectStoreError> {
        let real = fs::canonicalize(dir).await.map_err(|e| {
            ObjectStoreError::failed_by(
                format!(
                    "object store '{}': cannot resolve '{}'",
                    self.name,
                    dir.display()
                ),
                e,
            )
        })?;
        if real.starts_with(&self.root) {
            Ok(())
        } else {
            Err(ObjectStoreError::failed(format!(
                "object store '{}': '{}' leads outside the store folder",
                self.name,
                dir.display()
            )))
        }
    }

    async fn cleanup_tmp(tmp: &Path) {
        if let Err(cleanup) = fs::remove_file(tmp).await
            && cleanup.kind() != ErrorKind::NotFound
        {
            tracing::debug!(error = %cleanup, "cannot remove a temporary file");
        }
    }

    async fn atomic_replace(
        &self,
        dir: &Path,
        target: &Path,
        content: &[u8],
        what: &str,
        key: &str,
    ) -> Result<(), ObjectStoreError> {
        let tmp = dir.join(format!(".tmp-{:032x}", rand::random::<u128>()));
        let written = async {
            fs::write(&tmp, content).await?;
            fs::rename(&tmp, target).await
        }
        .await;
        if let Err(e) = written {
            Self::cleanup_tmp(&tmp).await;
            return Err(self.failed(what, key, e));
        }
        Ok(())
    }

    async fn write_content_type(
        &self,
        dir: &Path,
        target: &Path,
        content_type: &str,
        key: &str,
    ) -> Result<(), ObjectStoreError> {
        let ct = content_type_or_default(content_type);
        let meta = Self::type_file(target);
        if ct == DEFAULT_CONTENT_TYPE {
            match fs::remove_file(&meta).await {
                Ok(()) => {}
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(self.failed("write the content type of", key, e)),
            }
        } else {
            self.atomic_replace(dir, &meta, ct.as_bytes(), "write the content type of", key)
                .await?;
        }
        Ok(())
    }

    async fn write(
        &self,
        key: &str,
        content: &[u8],
        content_type: &str,
    ) -> Result<(), ObjectStoreError> {
        let (target, dir) = self.target(key)?;
        fs::create_dir_all(&dir)
            .await
            .map_err(|e| self.failed("write", key, e))?;
        self.refuse_links(&dir).await?;
        self.atomic_replace(&dir, &target, content, "write", key)
            .await?;
        self.write_content_type(&dir, &target, content_type, key)
            .await
    }

    /// Whether there is a regular file at the key (a symbolic link at the key itself is not one).
    async fn is_value(&self, target: &Path) -> Result<bool, io::Error> {
        match fs::symlink_metadata(target).await {
            Ok(meta) => Ok(meta.is_file()),
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
                Ok(false)
            }
            Err(e) => Err(e),
        }
    }

    async fn read_content_type(
        &self,
        target: &Path,
        key: &str,
    ) -> Result<String, ObjectStoreError> {
        let meta = Self::type_file(target);
        let bytes = match fs::read(&meta).await {
            Ok(b) => b,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                return Ok(DEFAULT_CONTENT_TYPE.to_owned());
            }
            Err(e) => return Err(self.failed("read the content type of", key, e)),
        };
        if bytes.len() > MAX_CONTENT_TYPE_LENGTH {
            return Err(ObjectStoreError::failed(format!(
                "object store '{}': the content type file of '{key}' does not hold a content type",
                self.name
            )));
        }
        let Ok(ct) = String::from_utf8(bytes) else {
            return Err(ObjectStoreError::failed(format!(
                "object store '{}': the content type file of '{key}' does not hold a content type",
                self.name
            )));
        };
        if ct.is_empty() || check_content_type(&ct).is_err() {
            return Err(ObjectStoreError::failed(format!(
                "object store '{}': the content type file of '{key}' does not hold a content type",
                self.name
            )));
        }
        Ok(ct)
    }

    async fn read(&self, key: &str) -> Result<Option<StoredObject>, ObjectStoreError> {
        let (target, dir) = self.target(key)?;
        if !self
            .is_value(&target)
            .await
            .map_err(|e| self.failed("read", key, e))?
        {
            return Ok(None);
        }
        self.refuse_links(&dir).await?;
        let size = match fs::metadata(&target).await {
            Ok(meta) => meta.len(),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(self.failed("read", key, e)),
        };
        if size > self.max_bytes as u64 {
            return Err(ObjectStoreError::failed(format!(
                "object store '{}': '{key}' is {size} bytes, over the limit of {}",
                self.name, self.max_bytes
            )));
        }
        let bytes = match fs::read(&target).await {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(self.failed("read", key, e)),
        };
        let content_type = self.read_content_type(&target, key).await?;
        Ok(Some(StoredObject {
            content: bytes,
            content_type,
        }))
    }

    async fn remove(&self, key: &str) -> Result<(), ObjectStoreError> {
        let (target, dir) = self.target(key)?;
        if self
            .is_value(&target)
            .await
            .map_err(|e| self.failed("delete", key, e))?
        {
            self.refuse_links(&dir).await?;
            match fs::remove_file(&target).await {
                Ok(()) => {}
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(self.failed("delete", key, e)),
            }
            match fs::remove_file(Self::type_file(&target)).await {
                Ok(()) => {}
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(self.failed("delete the content type of", key, e)),
            }
        }
        Ok(())
    }

    async fn read_upload(&self, id: &str) -> Result<Option<FolderUpload>, io::Error> {
        if !is_upload_id(id) {
            return Ok(None);
        }
        let meta_path = self.upload_dir(id).join("meta");
        let bytes = match fs::read(&meta_path).await {
            Ok(b) => b,
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
                return Ok(None);
            }
            Err(e) => return Err(e),
        };
        let text = String::from_utf8(bytes)
            .map_err(|_| io::Error::new(ErrorKind::InvalidData, "upload meta file is not UTF-8"))?;
        let lines: Vec<&str> = text.split('\n').collect();
        if lines.len() < 3 {
            return Err(io::Error::new(
                ErrorKind::InvalidData,
                "the upload's meta file is not complete",
            ));
        }
        let secs: i64 = lines[2].parse().map_err(|_| {
            io::Error::new(
                ErrorKind::InvalidData,
                "the upload's meta file holds no start time",
            )
        })?;
        let started = Timestamp::from_second(secs).map_err(|_| {
            io::Error::new(
                ErrorKind::InvalidData,
                "the upload's meta file holds an invalid start time",
            )
        })?;
        Ok(Some(FolderUpload {
            key: lines[0].to_owned(),
            content_type: lines[1].to_owned(),
            started,
        }))
    }

    async fn require_upload(&self, upload: &Upload) -> Result<FolderUpload, ObjectStoreError> {
        let maybe = self
            .read_upload(&upload.id)
            .await
            .map_err(|e| self.failed("read the upload of", &upload.key, e))?;
        match maybe {
            Some(u) if u.key == upload.key => Ok(u),
            _ => Err(no_upload(&self.name, upload)),
        }
    }

    async fn stored_part(&self, id: &str, number: u32) -> Option<(u64, String)> {
        let part_path = self.part_file(id, number);
        let meta = fs::symlink_metadata(&part_path).await.ok()?;
        if !meta.is_file() {
            return None;
        }
        let tag_bytes = fs::read(self.part_tag_file(id, number)).await.ok()?;
        let tag = String::from_utf8(tag_bytes).ok()?;
        Some((meta.len(), tag))
    }

    async fn remove_upload(&self, id: &str) -> Result<(), io::Error> {
        let dir = self.upload_dir(id);
        let meta = dir.join("meta");
        match fs::remove_file(&meta).await {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        let mut last_err = None;
        for _ in 0..3 {
            match fs::remove_dir_all(&dir).await {
                Ok(()) => return Ok(()),
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
                Err(e) => last_err = Some(e),
            }
        }
        match last_err {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
}

impl ObjectStore for FolderObjectStore {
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
            self.write(key, content, content_type).await
        })
    }

    fn get_object<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<StoredObject>, ObjectStoreError>> {
        Box::pin(self.read(key))
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        Box::pin(self.remove(key))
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

impl Presigner for FolderObjectStore {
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

impl Streamer for FolderObjectStore {
    fn open_stream<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<ObjectStream>, ObjectStoreError>> {
        Box::pin(async move {
            let (target, dir) = self.target(key)?;
            if !self
                .is_value(&target)
                .await
                .map_err(|e| self.failed("read", key, e))?
            {
                return Ok(None);
            }
            self.refuse_links(&dir).await?;
            let file = match File::open(&target).await {
                Ok(f) => f,
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
                Err(e) => return Err(self.failed("read", key, e)),
            };
            let meta = file
                .metadata()
                .await
                .map_err(|e| self.failed("read", key, e))?;
            if !meta.is_file() {
                return Err(ObjectStoreError::failed(format!(
                    "object store '{}': '{key}' is not a regular file",
                    self.name
                )));
            }
            let content_type = self.read_content_type(&target, key).await?;
            Ok(Some(ObjectStream {
                body: Box::pin(file),
                size: Some(meta.len()),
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
            let (target, dir) = self.target(key)?;
            check_content_type(&options.content_type)?;
            if let Some(size) = options.size {
                check_stream_size(size, self.max_stream_bytes)?;
            }
            fs::create_dir_all(&dir)
                .await
                .map_err(|e| self.failed("write", key, e))?;
            self.refuse_links(&dir).await?;

            let tmp = dir.join(format!(".tmp-{:032x}", rand::random::<u128>()));
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp)
                .await
                .map_err(|e| self.failed("write", key, e))?;

            let copy_res = copy_exact_async(
                &mut file,
                &mut reader,
                options.size,
                self.max_stream_bytes,
                None,
            )
            .await;

            drop(file);

            if let Err(err) = copy_res {
                Self::cleanup_tmp(&tmp).await;
                return Err(match err {
                    CopyError::Argument(arg) => arg,
                    CopyError::Io(io_err) => self.failed("write", key, io_err),
                });
            }

            if let Err(e) = fs::rename(&tmp, &target).await {
                Self::cleanup_tmp(&tmp).await;
                return Err(self.failed("write", key, e));
            }

            self.write_content_type(&dir, &target, &options.content_type, key)
                .await
        })
    }
}

impl Lister for FolderObjectStore {
    fn list_page<'a>(
        &'a self,
        options: ListOptions,
    ) -> BoxFuture<'a, Result<ListPage, ObjectStoreError>> {
        Box::pin(async move {
            let limit = options.limit.unwrap_or(MAX_LIST_LIMIT);
            let mut entries = Vec::new();
            let mut stack: Vec<(PathBuf, String)> = vec![(self.root.clone(), String::new())];

            while let Some((dir, rel_prefix)) = stack.pop() {
                let mut rd = match fs::read_dir(&dir).await {
                    Ok(rd) => rd,
                    Err(e) if e.kind() == ErrorKind::NotFound => continue,
                    Err(e) => {
                        return Err(ObjectStoreError::failed_by(
                            format!("object store '{}': cannot list", self.name),
                            e,
                        ));
                    }
                };
                while let Some(entry) = rd.next_entry().await.map_err(|e| {
                    ObjectStoreError::failed_by(
                        format!("object store '{}': cannot list", self.name),
                        e,
                    )
                })? {
                    let os_name = entry.file_name();
                    let Some(name) = os_name.to_str() else {
                        continue;
                    };
                    if name.starts_with('.') {
                        continue;
                    }
                    let ft = match entry.file_type().await {
                        Ok(ft) => ft,
                        Err(e) if e.kind() == ErrorKind::NotFound => continue,
                        Err(e) => {
                            return Err(ObjectStoreError::failed_by(
                                format!("object store '{}': cannot list", self.name),
                                e,
                            ));
                        }
                    };
                    if ft.is_symlink() {
                        continue;
                    }
                    let rel_key = if rel_prefix.is_empty() {
                        name.to_owned()
                    } else {
                        format!("{rel_prefix}/{name}")
                    };
                    if ft.is_dir() {
                        stack.push((entry.path(), rel_key));
                    } else if ft.is_file() {
                        if !rel_key.starts_with(&options.prefix)
                            || rel_key.as_str() <= options.after.as_str()
                            || check_key(&rel_key).is_err()
                        {
                            continue;
                        }
                        let meta = match entry.metadata().await {
                            Ok(m) => m,
                            Err(e) if e.kind() == ErrorKind::NotFound => continue,
                            Err(e) => {
                                return Err(ObjectStoreError::failed_by(
                                    format!("object store '{}': cannot list", self.name),
                                    e,
                                ));
                            }
                        };
                        entries.push(ListEntry {
                            key: rel_key,
                            size: meta.len(),
                        });
                    }
                }
            }

            Ok(page_of(entries, limit))
        })
    }
}

impl Multiparter for FolderObjectStore {
    fn start_upload<'a>(
        &'a self,
        key: &'a str,
        options: UploadOptions,
    ) -> BoxFuture<'a, Result<Upload, ObjectStoreError>> {
        Box::pin(async move {
            check_key(key)?;
            let id = new_upload_id();
            let dir = self.upload_dir(&id);
            fs::create_dir_all(&dir)
                .await
                .map_err(|e| self.failed("start an upload to", key, e))?;
            let ct = content_type_or_default(&options.content_type);
            let started = self.clock().now().as_second();
            let meta = format!("{key}\n{ct}\n{started}\n");
            let meta_path = dir.join("meta");
            self.atomic_replace(&dir, &meta_path, meta.as_bytes(), "start an upload to", key)
                .await?;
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
            check_stream_size(options.size, self.max_stream_bytes)?;
            self.require_upload(upload).await?;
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
            self.require_upload(upload).await?;
            let dir = self.upload_dir(&upload.id);
            let target = self.part_file(&upload.id, part_number);
            let tmp = dir.join(format!(".tmp-{:032x}", rand::random::<u128>()));

            let mut file = match OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp)
                .await
            {
                Ok(f) => f,
                Err(e) if e.kind() == ErrorKind::NotFound => {
                    return Err(no_upload(&self.name, upload));
                }
                Err(e) => return Err(self.failed("write a part of", &upload.key, e)),
            };

            let mut hasher = Sha256::new();
            let copy_res = copy_exact_async(
                &mut file,
                &mut reader,
                Some(size),
                self.max_stream_bytes,
                Some(&mut hasher),
            )
            .await;

            drop(file);

            if let Err(err) = copy_res {
                Self::cleanup_tmp(&tmp).await;
                return Err(match err {
                    CopyError::Argument(arg) => arg,
                    CopyError::Io(io_err) => self.failed("write a part of", &upload.key, io_err),
                });
            }

            if let Err(e) = fs::rename(&tmp, &target).await {
                Self::cleanup_tmp(&tmp).await;
                if e.kind() == ErrorKind::NotFound {
                    return Err(no_upload(&self.name, upload));
                }
                return Err(self.failed("write a part of", &upload.key, e));
            }

            let tag = part_tag(hasher);
            let tag_path = self.part_tag_file(&upload.id, part_number);
            self.atomic_replace(
                &dir,
                &tag_path,
                tag.as_bytes(),
                "write a part of",
                &upload.key,
            )
            .await?;
            Ok(Part {
                number: part_number,
                etag: tag,
            })
        })
    }

    fn complete_upload<'a>(
        &'a self,
        upload: &'a Upload,
        parts: &'a [Part],
    ) -> BoxFuture<'a, Result<u64, ObjectStoreError>> {
        Box::pin(async move {
            let meta = self.require_upload(upload).await?;
            let mut stored: HashMap<u32, (u64, String)> = HashMap::with_capacity(parts.len());
            for p in parts {
                if let Some(info) = self.stored_part(&upload.id, p.number).await {
                    stored.insert(p.number, info);
                }
            }
            let total = check_parts(parts, |n| stored.get(&n).cloned())?;
            if let Err(e) = check_stream_size(total, self.max_stream_bytes) {
                if let Err(cleanup) = self.remove_upload(&upload.id).await {
                    tracing::debug!(error = %cleanup, "cannot remove oversized upload");
                }
                return Err(e);
            }

            let (target, dir) = self.target(&meta.key)?;
            fs::create_dir_all(&dir)
                .await
                .map_err(|e| self.failed("write", &meta.key, e))?;
            self.refuse_links(&dir).await?;

            let tmp = dir.join(format!(".tmp-{:032x}", rand::random::<u128>()));
            let mut out_file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp)
                .await
                .map_err(|e| self.failed("complete the upload of", &meta.key, e))?;

            let mut written: u64 = 0;
            for p in parts {
                let mut part_file = match File::open(self.part_file(&upload.id, p.number)).await {
                    Ok(f) => f,
                    Err(e) if e.kind() == ErrorKind::NotFound => {
                        drop(out_file);
                        Self::cleanup_tmp(&tmp).await;
                        return Err(no_upload(&self.name, upload));
                    }
                    Err(e) => {
                        drop(out_file);
                        Self::cleanup_tmp(&tmp).await;
                        return Err(self.failed("complete the upload of", &meta.key, e));
                    }
                };
                match async_copy(&mut part_file, &mut out_file).await {
                    Ok(n) => written = written.saturating_add(n),
                    Err(e) => {
                        drop(out_file);
                        Self::cleanup_tmp(&tmp).await;
                        return Err(self.failed("complete the upload of", &meta.key, e));
                    }
                }
            }
            if let Err(e) = out_file.flush().await {
                drop(out_file);
                Self::cleanup_tmp(&tmp).await;
                return Err(self.failed("complete the upload of", &meta.key, e));
            }
            drop(out_file);

            if written != total {
                Self::cleanup_tmp(&tmp).await;
                return Err(ObjectStoreError::failed(format!(
                    "object store '{}': part size changed while completing '{}'",
                    self.name, meta.key
                )));
            }

            if let Err(e) = fs::rename(&tmp, &target).await {
                Self::cleanup_tmp(&tmp).await;
                return Err(self.failed("complete the upload of", &meta.key, e));
            }

            self.write_content_type(&dir, &target, &meta.content_type, &meta.key)
                .await?;
            self.remove_upload(&upload.id)
                .await
                .map_err(|e| self.failed("clear the upload of", &upload.key, e))?;
            Ok(total)
        })
    }

    fn abort_upload<'a>(
        &'a self,
        upload: &'a Upload,
    ) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        Box::pin(async move {
            let maybe = self
                .read_upload(&upload.id)
                .await
                .map_err(|e| self.failed("abort the upload of", &upload.key, e))?;
            let Some(u) = maybe else {
                return Ok(());
            };
            if u.key != upload.key {
                return Ok(());
            }
            self.remove_upload(&upload.id)
                .await
                .map_err(|e| self.failed("abort the upload of", &upload.key, e))
        })
    }

    fn abort_uploads_before<'a>(
        &'a self,
        before: Timestamp,
    ) -> BoxFuture<'a, Result<usize, ObjectStoreError>> {
        Box::pin(async move {
            let uploads_root = self.root.join(UPLOADS_DIR);
            let mut rd = match fs::read_dir(&uploads_root).await {
                Ok(rd) => rd,
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(0),
                Err(e) => {
                    return Err(ObjectStoreError::failed_by(
                        format!("object store '{}': cannot list the uploads", self.name),
                        e,
                    ));
                }
            };
            let mut aborted = 0usize;
            while let Some(entry) = rd.next_entry().await.map_err(|e| {
                ObjectStoreError::failed_by(
                    format!("object store '{}': cannot list the uploads", self.name),
                    e,
                )
            })? {
                let os_name = entry.file_name();
                let Some(id) = os_name.to_str() else {
                    continue;
                };
                if !is_upload_id(id) {
                    continue;
                }
                match self.read_upload(id).await {
                    Err(_) => {}
                    Ok(None) => {
                        // Leftover folder without meta file: clean if directory mtime is before cutoff.
                        if let Ok(meta) = entry.metadata().await
                            && let Ok(modified) = meta.modified()
                            && let Ok(ts) = Timestamp::try_from(modified)
                            && ts < before
                            && let Err(cleanup) = self.remove_upload(id).await
                        {
                            tracing::debug!(error = %cleanup, "cannot remove leftover upload folder");
                        }
                    }
                    Ok(Some(u)) => {
                        if u.started < before {
                            self.remove_upload(id).await.map_err(|e| {
                                ObjectStoreError::failed_by(
                                    format!("object store '{}': cannot abort an upload", self.name),
                                    e,
                                )
                            })?;
                            aborted += 1;
                        }
                    }
                }
            }
            Ok(aborted)
        })
    }
}
