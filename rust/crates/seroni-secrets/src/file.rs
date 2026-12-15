//! File-system secret store driver (`<dir>/<client>/<name>`).

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use regex::Regex;
use seroni_core::{Boot, BoxFuture, ClientId};

use crate::cache::{CachePolicy, CachedSecretStore};
use crate::ref_name::check_secret_name;
use crate::store::{SecretResult, SecretStore, SecretStoreError, SecretStoreFactory, SecretValue};

/// Default file size cap (`64 KiB`).
pub const DEFAULT_MAX_BYTES: usize = 65_536;
/// Hard upper bound for `max_bytes` (`1 MiB`).
pub const MAX_ALLOWED_BYTES: usize = 1_048_576;

fn client_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[A-Za-z0-9_-][A-Za-z0-9._-]*$").expect("valid client regex")
    })
}

/// Factory building a file-backed [`SecretStore`].
#[derive(Debug, Clone)]
pub struct FileStoreFactory {
    directory: PathBuf,
    max_bytes: usize,
    cache: CachePolicy,
}

impl FileStoreFactory {
    /// Creates a file store rooted at absolute `directory`.
    pub fn new(directory: impl Into<PathBuf>) -> Self {
        Self {
            directory: directory.into(),
            max_bytes: DEFAULT_MAX_BYTES,
            cache: CachePolicy::default_policy(),
        }
    }

    /// Sets the per-file size limit (`1..=1,048,576`).
    pub const fn with_max_bytes(mut self, max_bytes: usize) -> Self {
        self.max_bytes = max_bytes;
        self
    }

    /// Sets the cache policy.
    pub const fn with_cache(mut self, cache: CachePolicy) -> Self {
        self.cache = cache;
        self
    }
}

impl SecretStoreFactory for FileStoreFactory {
    fn create(&self, name: &str, boot: &Boot) -> Result<Arc<dyn SecretStore>, String> {
        if !self.directory.is_absolute() {
            return Err(format!(
                "directory must be an absolute path, was {}",
                self.directory.display()
            ));
        }
        if !(1..=MAX_ALLOWED_BYTES).contains(&self.max_bytes) {
            return Err(format!(
                "max_bytes must be 1 to {MAX_ALLOWED_BYTES}, was {}",
                self.max_bytes
            ));
        }
        self.cache.validate()?;
        let meta = fs::metadata(&self.directory)
            .map_err(|_| format!("directory {} is not a directory", self.directory.display()))?;
        if !meta.is_dir() {
            return Err(format!(
                "directory {} is not a directory",
                self.directory.display()
            ));
        }
        let root = fs::canonicalize(&self.directory)
            .map_err(|_| "directory cannot be resolved".to_owned())?;
        let inner: Arc<dyn SecretStore> = Arc::new(FileSecretStore {
            instance: name.to_owned(),
            root,
            max_bytes: self.max_bytes,
            warned: Mutex::new(HashSet::new()),
        });
        CachedSecretStore::wrap(inner, self.cache, boot.clock())
    }
}

struct FileSecretStore {
    instance: String,
    root: PathBuf,
    max_bytes: usize,
    warned: Mutex<HashSet<PathBuf>>,
}

impl SecretStore for FileSecretStore {
    fn find<'a>(
        &'a self,
        client: &'a ClientId,
        name: &'a str,
    ) -> BoxFuture<'a, Result<SecretResult, SecretStoreError>> {
        Box::pin(async move {
            check_secret_name(name).map_err(|e| SecretStoreError::InvalidName(e.to_string()))?;
            let c = client.as_str();
            if !client_re().is_match(c) {
                return Ok(SecretResult::Refused {
                    reason: format!(
                        "secret store '{}' (file) cannot hold a client id starting with a dot",
                        self.instance
                    ),
                });
            }
            let target = self.root.join(c).join(name);
            let resolved = match fs::canonicalize(&target) {
                Ok(p) => p,
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(SecretResult::NotFound),
                Err(_) => {
                    return Err(SecretStoreError::Store(format!(
                        "secret store '{}': cannot resolve secret {name} of client {c}",
                        self.instance
                    )));
                }
            };

            let under_root = resolved.starts_with(&self.root);
            let file_ok = resolved.file_name().and_then(|s| s.to_str()) == Some(name);
            let parent_ok = resolved
                .parent()
                .and_then(Path::file_name)
                .and_then(|s| s.to_str())
                == Some(c);
            if !under_root || !file_ok || !parent_ok {
                tracing::warn!(
                    store = %self.instance,
                    secret = name,
                    client = c,
                    "secret resolves outside directory or to another name; ignored"
                );
                return Ok(SecretResult::NotFound);
            }

            if !exact_case_path(&self.root, c, name) {
                tracing::warn!(
                    store = %self.instance,
                    secret = name,
                    client = c,
                    "secret differs in case from filesystem entry; ignored"
                );
                return Ok(SecretResult::NotFound);
            }

            let file = match File::open(&resolved) {
                Ok(f) => f,
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(SecretResult::NotFound),
                Err(_) => {
                    return Err(SecretStoreError::Store(format!(
                        "secret store '{}': cannot read secret {name} of client {c}",
                        self.instance
                    )));
                }
            };
            let meta = file.metadata().map_err(|_| {
                SecretStoreError::Store(format!(
                    "secret store '{}': cannot stat secret {name} of client {c}",
                    self.instance
                ))
            })?;
            if !meta.is_file() {
                return Ok(SecretResult::NotFound);
            }
            self.warn_if_world_readable(&resolved, &meta, c, name);

            let mut buf = Vec::new();
            let mut limited = file.take((self.max_bytes + 1) as u64);
            limited.read_to_end(&mut buf).map_err(|_| {
                SecretStoreError::Store(format!(
                    "secret store '{}': cannot read secret {name} of client {c}",
                    self.instance
                ))
            })?;
            if buf.len() > self.max_bytes {
                return Err(SecretStoreError::Store(format!(
                    "secret store '{}': secret {name} of client {c} is larger than max_bytes ({})",
                    self.instance, self.max_bytes
                )));
            }
            let Ok(mut text) = String::from_utf8(buf) else {
                return Err(SecretStoreError::Store(format!(
                    "secret store '{}': secret {name} of client {c} is not valid UTF-8",
                    self.instance
                )));
            };
            if let Some(stripped) = text.strip_suffix("\r\n") {
                text = stripped.to_owned();
            } else if let Some(stripped) = text.strip_suffix('\n') {
                text = stripped.to_owned();
            }
            if text.is_empty() {
                return Ok(SecretResult::NotFound);
            }
            Ok(SecretResult::Found(SecretValue::new(text)))
        })
    }
}

impl FileSecretStore {
    #[cfg(unix)]
    fn warn_if_world_readable(&self, path: &Path, meta: &fs::Metadata, client: &str, name: &str) {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o004 != 0 {
            let mut warned = self.warned.lock().unwrap_or_else(|e| e.into_inner());
            if warned.insert(path.to_path_buf()) {
                tracing::warn!(
                    store = %self.instance,
                    client,
                    secret = name,
                    "secret file is readable by all local users (mode has o+r)"
                );
            }
        }
    }

    #[cfg(not(unix))]
    fn warn_if_world_readable(
        &self,
        _path: &Path,
        _meta: &fs::Metadata,
        _client: &str,
        _name: &str,
    ) {
    }
}

fn exact_case_path(root: &Path, client: &str, name: &str) -> bool {
    exact_entry_name(root, client) && exact_entry_name(&root.join(client), name)
}

fn exact_entry_name(dir: &Path, expected: &str) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    entries
        .flatten()
        .any(|e| e.file_name().to_str() == Some(expected))
}
