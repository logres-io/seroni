//! Object stores (object-stores contract): named byte values kept by key, with whole-value
//! operations (`put`, `get`, `delete`), optional capabilities (signed URLs, streaming, prefix
//! listing, and multipart uploads), and three drivers: `memory`, `folder` (allowed only when
//! `APP_ENV` is `local` or `test`), and `s3` (feature `s3`, on the AWS SDK for Rust).
//!
//! Optional signed HTTP routes for `memory` and `folder` live in [`routes`] (feature `routes`).
//!
//! ```
//! use seroni_objectstore::{MemoryStore, ObjectStoreFactory};
//! # async fn demo() -> Result<(), Box<dyn std::error::Error>> {
//! let store = MemoryStore::new().create("archive", "local").await?;
//! store.put("sets/2026-10-21/apply-1.json", b"{}").await?;
//! assert_eq!(store.get("sets/2026-10-21/apply-1.json").await?, Some(b"{}".to_vec()));
//! store.delete("sets/2026-10-21/apply-1.json").await?;
//! # Ok(()) }
//! ```

mod capabilities;
mod factories;
mod folder;
mod key;
mod memory;
#[cfg(feature = "routes")]
pub mod routes;
#[cfg(feature = "s3")]
mod s3;
mod signed_url;
mod store;
mod stores;
#[cfg(feature = "testing")]
pub mod testing;

pub use capabilities::{
    BoxAsyncRead, DEFAULT_MAX_STREAM_BYTES, DEFAULT_URL_EXPIRY, ListEntry, ListOptions, ListPage,
    Lister, MAX_LIST_LIMIT, MAX_PARTS, MAX_UPLOAD_ID_LENGTH, MAX_URL_EXPIRY, MIN_PART_BYTES,
    MIN_URL_EXPIRY, Multiparter, ObjectStream, Part, PartUrlOptions, Presigner, ReadUrlOptions,
    SignedUrl, Streamer, Upload, UploadOptions, WriteStreamOptions, WriteUrlOptions,
    abort_expired_uploads, abort_upload, bare_etag, check_parts, check_stream_size, check_upload,
    complete_upload, list, open_stream, part_url, read_url, start_upload, write_part, write_stream,
    write_url,
};
#[cfg(feature = "s3")]
pub use factories::S3Store;
pub use factories::{DEFAULT_MAX_BYTES, FolderStore, MemoryStore, ObjectStoreFactory};
pub use folder::FolderObjectStore;
pub use key::{
    MAX_DOWNLOAD_NAME_LENGTH, MAX_KEY_LENGTH, check_download_name, check_key, check_prefix,
};
pub use memory::MemoryObjectStore;
#[cfg(feature = "s3")]
pub use s3::S3ObjectStore;
pub use signed_url::{DEFAULT_SIGNED_PATH, SignedRequest, SignedUrlError};
pub use store::{
    DEFAULT_CONTENT_TYPE, MAX_CONTENT_TYPE_LENGTH, ObjectStore, ObjectStoreError, StoredObject,
    check_content_type, content_type_or_default,
};
pub use stores::{
    DEFAULT_UPLOAD_CLEANUP_INTERVAL, DEFAULT_UPLOAD_MAX_AGE, MAX_UPLOAD_CLEANUP_INTERVAL,
    MAX_UPLOAD_MAX_AGE, MIN_UPLOAD_CLEANUP_INTERVAL, MIN_UPLOAD_MAX_AGE, ObjectStores,
    ObjectStoresBuilder, ObjectStoresDeclared, ObjectStoresModule, UPLOAD_CLEANUP_LOOP, settings,
};
