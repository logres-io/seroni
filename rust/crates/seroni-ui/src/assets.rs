//! Embedded static UI-kit assets (`kit.css`, `datastar.js`, `lucide-sprite.svg`, islands,
//! license notices) with SHA-256 cache busting, ETag/304, and opt-in brotli/gzip compression
//! (`docs/contracts/server-rendered-ui.md` sections 4 and 12).

use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use axum::body::Body;
use http::header::{
    ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, ETAG,
    IF_NONE_MATCH, VARY,
};
use http::{HeaderMap, HeaderValue, Method, Response, StatusCode};
use seroni_http::compress::{self, Coding};
use sha2::{Digest, Sha256};
use url::form_urlencoded;

use crate::theme::{ThemeError, check_file};

/// Default URL prefix under which UI-kit assets are served.
pub const DEFAULT_PREFIX: &str = "/fw-ui/";

/// Alias path where the Lucide icon sprite also answers (matching specs & fixtures).
pub const SPRITE_ALIAS_PATH: &str = "/icons/lucide-sprite.svg";

/// Logical asset name of the Lucide icon sprite.
pub const SPRITE_NAME: &str = "lucide-sprite.svg";

/// Vendored Datastar version.
pub const DATASTAR_VERSION: &str = "1.0.5";

/// Expected SHA-256 of `datastar.js`.
pub const DATASTAR_SHA256: &str =
    "7380e0344b7f937d80ad70ededa1c28578173157ee4748be1850991491d911fd";

/// Vendored Mermaid version.
pub const MERMAID_VERSION: &str = "12.3.0";

/// Expected SHA-256 of `mermaid.min.js`.
pub const MERMAID_SHA256: &str = "336df803d87a38b70a01e736e666c8f7601d2ce42f5e47c8fafe5d721074b9a3";

/// Expected SHA-256 of `fc-code-editor.js`.
pub const CODE_EDITOR_SHA256: &str =
    "409b5b50e1544b21cbc07b7d5a9bd36c8ac9fe2e5cbd29cf904b683278b49367";

/// Expected SHA-256 of `fc-diagram.js`.
pub const DIAGRAM_SHA256: &str = "a2e44d19efabcc50964f8fbaeb7da7d43e3c553864e3bb94ba185c75ca23945c";

/// Expected SHA-256 of `fc-push.js`, the island that defines the `<fc-push>` element (built from
/// `ui-kit/islands/push`; the Java copy under `fw-ui/` is the single source directory).
pub const PUSH_SHA256: &str = "dc9369c2148d596f333cc003f87579fb21119d19a5ca980411ee8e6b273c7d2f";

/// Logical asset name of the island that defines the `<fc-push>` element.
pub const PUSH_SCRIPT: &str = "fc-push.js";

const EMBEDDED_FILES: [(&str, &[u8]); 12] = [
    ("kit.css", include_bytes!("../assets/kit.css")),
    ("datastar.js", include_bytes!("../assets/datastar.js")),
    (
        "lucide-sprite.svg",
        include_bytes!("../assets/lucide-sprite.svg"),
    ),
    (
        "fc-code-editor.js",
        include_bytes!("../assets/fc-code-editor.js"),
    ),
    ("fc-diagram.js", include_bytes!("../assets/fc-diagram.js")),
    ("fc-push.js", include_bytes!("../assets/fc-push.js")),
    ("mermaid.min.js", include_bytes!("../assets/mermaid.min.js")),
    (
        "KIT-THIRD-PARTY-NOTICES.md",
        include_bytes!("../assets/KIT-THIRD-PARTY-NOTICES.md"),
    ),
    (
        "LICENSE-codemirror.md",
        include_bytes!("../assets/LICENSE-codemirror.md"),
    ),
    (
        "LICENSE-datastar.md",
        include_bytes!("../assets/LICENSE-datastar.md"),
    ),
    (
        "LICENSE-lucide.txt",
        include_bytes!("../assets/LICENSE-lucide.txt"),
    ),
    (
        "LICENSE-mermaid.md",
        include_bytes!("../assets/LICENSE-mermaid.md"),
    ),
];

struct AssetFile {
    body: Vec<u8>,
    content_type: &'static str,
    etag: String,
    version: String,
    /// The brotli and gzip bodies: made by the first request that negotiates the coding and kept for
    /// the life of the instance; `None` when the compressed body is not smaller than the file.
    brotli: OnceLock<Option<Vec<u8>>>,
    gzip: OnceLock<Option<Vec<u8>>>,
}

impl AssetFile {
    fn new(name: &str, body: Vec<u8>) -> Self {
        let digest = Sha256::digest(&body);
        let hex_str = hex::encode(digest);
        let etag = format!("\"{}\"", &hex_str[..32]);
        let version = hex_str[..12].to_owned();
        let content_type = content_type_for(name);
        Self {
            body,
            content_type,
            etag,
            version,
            brotli: OnceLock::new(),
            gzip: OnceLock::new(),
        }
    }

    /// The file compressed with `coding`, made on the first call and kept; `None` when the
    /// compressed body is not smaller than the file.
    fn encoded(&self, coding: Coding) -> Option<&[u8]> {
        let cell = match coding {
            Coding::Brotli => &self.brotli,
            Coding::Gzip => &self.gzip,
        };
        cell.get_or_init(|| {
            compress::encode(coding, &self.body).filter(|b| b.len() < self.body.len())
        })
        .as_deref()
    }
}

/// Immutable set of UI-kit and application static assets.
pub struct Assets {
    prefix: String,
    compress: bool,
    files: BTreeMap<String, AssetFile>,
    icons: BTreeSet<String>,
}

impl Assets {
    /// Loads the embedded UI-kit assets at [`DEFAULT_PREFIX`] (`/fw-ui/`).
    #[must_use]
    pub fn load() -> Self {
        let mut files = BTreeMap::new();
        for (name, bytes) in EMBEDDED_FILES {
            files.insert(name.to_owned(), AssetFile::new(name, bytes.to_vec()));
        }
        let icons = files
            .get(SPRITE_NAME)
            .map(|f| parse_sprite_icons(&f.body))
            .unwrap_or_default();
        Self {
            prefix: DEFAULT_PREFIX.to_owned(),
            compress: false,
            files,
            icons,
        }
    }

    /// Sets the URL mount prefix (normalized to start and end with `/`).
    #[must_use]
    pub fn with_prefix(mut self, prefix: &str) -> Self {
        let mut p = prefix.to_owned();
        if !p.starts_with('/') {
            p.insert(0, '/');
        }
        if !p.ends_with('/') {
            p.push('/');
        }
        self.prefix = p;
        self
    }

    /// Switches compression on or off (off by default). When on, each `text/css`,
    /// `text/javascript` and `image/svg+xml` file is compressed once per coding (brotli 9, gzip 9)
    /// by the first request that negotiates it and kept for the life of the instance; a compressed
    /// body that is not smaller than the file is not used. A compressed answer has the coding, the
    /// variant's `ETag` (suffix `-br` or `-gz`) and its `Content-Length`; `If-None-Match` matches
    /// the variant's tag or the plain tag (the `304` carries the tag that matched) and never
    /// another coding's; every answer for those files has `Vary: Accept-Encoding`.
    #[must_use]
    pub const fn with_compression(mut self, enabled: bool) -> Self {
        self.compress = enabled;
        self
    }

    /// Adds or replaces an application static file (e.g. a custom stylesheet or JS module).
    #[must_use]
    pub fn with_file(mut self, name: impl Into<String>, body: Vec<u8>) -> Self {
        let name = name.into();
        let file = AssetFile::new(&name, body);
        self.files.insert(name, file);
        self
    }

    /// Validates an application CSS theme file with [`check_file`] and registers it as a static
    /// asset (contract section 18 rules 7 and 8).
    ///
    /// # Errors
    ///
    /// Returns [`ThemeError::InvalidFile`] if `name` does not end with `.css` or `css` fails
    /// [`check_file`].
    pub fn with_theme(self, name: impl Into<String>, css: Vec<u8>) -> Result<Self, ThemeError> {
        let name = name.into();
        if !name.ends_with(".css") {
            return Err(ThemeError::InvalidFile(format!(
                "{name:?} is not a .css file"
            )));
        }
        check_file(&css)?;
        Ok(self.with_file(name, css))
    }

    /// Returns the URL mount prefix (always ends with `/`).
    #[must_use]
    pub fn prefix(&self) -> &str {
        &self.prefix
    }

    /// Returns all known asset names, sorted.
    #[must_use]
    pub fn names(&self) -> Vec<&str> {
        self.files.keys().map(String::as_str).collect()
    }

    /// Returns the cache-busted URL for asset `name` (`"<prefix><name>?v=<hash12>"`), or `None` if unknown.
    #[must_use]
    pub fn url(&self, name: &str) -> Option<String> {
        let f = self.files.get(name)?;
        Some(format!("{}{}?v={}", self.prefix, name, f.version))
    }

    /// Returns the unversioned sprite URL (`"<prefix>lucide-sprite.svg"`) for `<use href>`.
    #[must_use]
    pub fn sprite_url(&self) -> String {
        format!("{}{SPRITE_NAME}", self.prefix)
    }

    /// Reports whether the Lucide sprite defines icon `name`.
    #[must_use]
    pub fn has_icon(&self, name: &str) -> bool {
        self.icons.contains(name)
    }

    /// Returns the raw bytes of asset `name`, if present.
    #[must_use]
    pub fn bytes(&self, name: &str) -> Option<&[u8]> {
        self.files.get(name).map(|f| f.body.as_slice())
    }

    /// Serves a `GET` or `HEAD` request for `path` (either under [`Self::prefix`] or [`SPRITE_ALIAS_PATH`]).
    #[must_use]
    pub fn serve(
        &self,
        method: &Method,
        path: &str,
        query: Option<&str>,
        headers: &HeaderMap,
    ) -> Response<Body> {
        if *method != Method::GET && *method != Method::HEAD {
            return Response::builder()
                .status(StatusCode::METHOD_NOT_ALLOWED)
                .body(Body::empty())
                .unwrap_or_else(|_| Response::new(Body::empty()));
        }
        let name = if path == SPRITE_ALIAS_PATH {
            SPRITE_NAME
        } else if let Some(rest) = path.strip_prefix(&self.prefix) {
            rest
        } else {
            return not_found();
        };
        let Some(file) = self.files.get(name) else {
            return not_found();
        };

        let versioned = query.is_some_and(|q| {
            form_urlencoded::parse(q.as_bytes()).any(|(k, v)| k == "v" && v == file.version)
        });
        let cache_control = if versioned {
            "public, max-age=31536000, immutable"
        } else {
            "public, max-age=300"
        };

        let coded = self.compress && compress::compressible(file.content_type);
        let variant = if coded {
            headers
                .get(ACCEPT_ENCODING)
                .and_then(|v| v.to_str().ok())
                .and_then(compress::negotiate)
                .and_then(|c| file.encoded(c).map(|b| (c, b)))
        } else {
            None
        };
        let tag = variant.map_or_else(
            || file.etag.clone(),
            |(c, _)| compress::variant_tag(&file.etag, c),
        );

        if let Some(inm) = headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok()) {
            // The tag of the representation answered, or the plain tag (a client that stored the
            // uncompressed body); the 304 carries the one that matched.
            let matched = if matches_etag(inm, &tag) {
                Some(&tag)
            } else if tag != file.etag && matches_etag(inm, &file.etag) {
                Some(&file.etag)
            } else {
                None
            };
            if let Some(matched) = matched {
                let mut builder = Response::builder()
                    .status(StatusCode::NOT_MODIFIED)
                    .header(ETAG, matched)
                    .header(CACHE_CONTROL, cache_control);
                if coded {
                    builder = builder.header(VARY, "Accept-Encoding");
                }
                return builder
                    .body(Body::empty())
                    .unwrap_or_else(|_| Response::new(Body::empty()));
            }
        }

        let payload: &[u8] = variant.map_or(file.body.as_slice(), |(_, b)| b);
        let mut builder = Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, HeaderValue::from_static(file.content_type))
            .header(ETAG, &tag)
            .header(CACHE_CONTROL, cache_control)
            .header(CONTENT_LENGTH, payload.len())
            .header("X-Content-Type-Options", "nosniff");
        if coded {
            builder = builder.header(VARY, "Accept-Encoding");
        }
        if let Some((coding, _)) = variant {
            builder = builder.header(CONTENT_ENCODING, coding.as_str());
        }
        let body = if *method == Method::HEAD {
            Body::empty()
        } else {
            Body::from(payload.to_vec())
        };
        builder
            .body(body)
            .unwrap_or_else(|_| Response::new(Body::empty()))
    }
}

pub(crate) fn matches_etag(header: &str, etag: &str) -> bool {
    header.split(',').any(|part| {
        let t = part.trim();
        t == "*" || t == etag || t.strip_prefix("W/") == Some(etag)
    })
}

fn not_found() -> Response<Body> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .body(Body::empty())
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

fn content_type_for(name: &str) -> &'static str {
    if name.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if name.ends_with(".js") {
        "text/javascript; charset=utf-8"
    } else if name.ends_with(".svg") {
        "image/svg+xml"
    } else if name.ends_with(".md") || name.ends_with(".txt") {
        "text/plain; charset=utf-8"
    } else if name.ends_with(".json") {
        "application/json; charset=utf-8"
    } else if name.ends_with(".woff2") {
        "font/woff2"
    } else {
        "application/octet-stream"
    }
}

fn parse_sprite_icons(svg: &[u8]) -> BTreeSet<String> {
    let mut set = BTreeSet::new();
    let text = String::from_utf8_lossy(svg);
    let mut rest = text.as_ref();
    while let Some(pos) = rest.find("id=\"i-") {
        let after = &rest[pos + 6..];
        if let Some(end) = after.find('"') {
            set.insert(after[..end].to_owned());
            rest = &after[end + 1..];
        } else {
            break;
        }
    }
    set
}

#[cfg(test)]
mod tests {
    use super::*;

    /// go/ui/assets TestEachVariantIsCompressedOnceAndKept: nothing is compressed at load, a coding
    /// nobody asked for is never made, and later requests are answered from the same bytes.
    #[test]
    fn each_variant_is_compressed_once_and_kept() {
        let assets = Assets::load().with_compression(true);
        let file = &assets.files["datastar.js"];
        assert!(file.brotli.get().is_none() && file.gzip.get().is_none());
        let mut h = HeaderMap::new();
        h.insert(ACCEPT_ENCODING, HeaderValue::from_static("br"));
        let path = format!("{}datastar.js", assets.prefix());
        let first = assets.serve(&Method::GET, &path, None, &h);
        assert_eq!(first.headers().get(CONTENT_ENCODING).unwrap(), "br");
        let kept = file.brotli.get().and_then(|b| b.as_deref()).unwrap();
        assert!(!kept.is_empty());
        assert!(
            file.gzip.get().is_none(),
            "the gzip variant was made without a request for it"
        );
        let kept_ptr = kept.as_ptr();
        let _again = assets.serve(&Method::GET, &path, None, &h);
        let again = file.brotli.get().and_then(|b| b.as_deref()).unwrap();
        assert_eq!(
            again.as_ptr(),
            kept_ptr,
            "the second request compressed again"
        );
    }
}
