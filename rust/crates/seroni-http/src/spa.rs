//! Built SPA static asset serving and fallback (`docs/contracts/static-assets-and-spa.md`).

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

use axum::body::Body;
use http::header::{ALLOW, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, ETAG, IF_NONE_MATCH};
use http::response::Builder as ResponseBuilder;
use http::{HeaderName, HeaderValue, Method, Response, StatusCode};
use regex::Regex;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::error::error_envelope_bytes;

/// Default maximum files indexed in an SPA (`10,000`).
pub const DEFAULT_MAX_FILES: usize = 10_000;
/// Default maximum total bytes indexed in an SPA (`64 MiB`).
pub const DEFAULT_MAX_BYTES: usize = 64 * 1024 * 1024;

const IMMUTABLE_CACHE: &str = "public, max-age=31536000, immutable";
const NOT_BUILT_TEXT: &str = "Frontend not built into this application. Run the web build (pnpm --dir web build) and rebuild.\n";
const HASHES_FILE: &str = "csp-hashes.json";
const BASELINE_CSP: &str = "frame-ancestors 'none'; object-src 'none'; base-uri 'self'";

fn hash_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^sha(256|384|512)-[A-Za-z0-9+/]+={0,2}$").expect("valid CSP hash regex")
    })
}

fn segment_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[A-Za-z0-9._~-]+$").expect("valid segment regex")
    })
}

/// Content-Security-Policy and paired browser security headers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Csp {
    value: String,
    strict: bool,
}

impl Csp {
    /// Platform baseline CSP (`frame-ancestors 'none'; object-src 'none'; base-uri 'self'`).
    pub fn baseline() -> Self {
        Self {
            value: BASELINE_CSP.to_owned(),
            strict: false,
        }
    }

    /// Strict CSP with optional inline script hashes (`sha256-...`, `sha384-...`, `sha512-...`),
    /// paired with `Cross-Origin-Opener-Policy: same-origin` and `Permissions-Policy`.
    pub fn strict(script_hashes: &[&str]) -> Result<Self, String> {
        let mut script = String::from("script-src 'self'");
        for h in script_hashes {
            if !hash_re().is_match(h) {
                return Err(format!(
                    "a script hash must be sha256-, sha384- or sha512- followed by base64, without quotes: {h:?}"
                ));
            }
            script.push_str(" '");
            script.push_str(h);
            script.push('\'');
        }
        Ok(Self {
            strict: true,
            value: format!(
                "default-src 'self'; {script}; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'"
            ),
        })
    }

    /// Strict CSP with no inline script hashes.
    pub fn strict_default() -> Self {
        Self {
            strict: true,
            value: "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'".to_owned(),
        }
    }

    /// Returns the `Content-Security-Policy` header value.
    pub fn as_str(&self) -> &str {
        &self.value
    }

    /// Reports whether strict companion headers (`COOP`, `Permissions-Policy`) apply.
    pub const fn is_strict(&self) -> bool {
        self.strict
    }
}

/// Options configuring [`Spa`].
#[derive(Debug, Clone)]
pub struct SpaOptions {
    /// Mount prefix (`"/"` or `"/app"`). Default: `"/"`.
    pub prefix: String,
    /// Additional API prefixes (single segments) that always answer JSON 404.
    pub api_prefixes: Vec<String>,
    /// Hashed assets directory name. Default: `"assets"`.
    pub assets_directory: String,
    /// Maximum files indexed. Default: [`DEFAULT_MAX_FILES`].
    pub max_files: usize,
    /// Maximum total bytes indexed. Default: [`DEFAULT_MAX_BYTES`].
    pub max_bytes: usize,
    /// Explicit CSP override (`None` reads `csp-hashes.json` or falls back to [`Csp::strict_default`]).
    pub csp: Option<Csp>,
}

impl Default for SpaOptions {
    fn default() -> Self {
        Self {
            prefix: "/".to_owned(),
            api_prefixes: Vec::new(),
            assets_directory: "assets".to_owned(),
            max_files: DEFAULT_MAX_FILES,
            max_bytes: DEFAULT_MAX_BYTES,
            csp: None,
        }
    }
}

#[derive(Debug, Clone)]
struct IndexedFile {
    bytes: Vec<u8>,
    content_type: &'static str,
    etag: String,
}

/// In-memory index of a built SPA directory.
#[derive(Debug, Clone)]
pub struct Spa {
    source: String,
    prefix: Vec<String>,
    api_prefixes: Vec<String>,
    assets_directory: String,
    csp: Csp,
    files: HashMap<String, IndexedFile>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HashesDoc {
    script_hashes: Option<Vec<String>>,
}

impl Spa {
    /// Indexes all regular non-dotfile entries from a filesystem directory.
    ///
    /// A missing directory produces an empty index (see [`Self::has_index`]); `mount()` decides
    /// whether that is allowed based on `APP_ENV`.
    pub fn from_dir(dir: &Path, opts: SpaOptions) -> Result<Self, String> {
        let mut raw = BTreeMap::new();
        if dir.exists() {
            collect_dir(dir, dir, &mut raw, opts.max_files, opts.max_bytes)?;
        }
        Self::from_files_with_source(dir.display().to_string(), raw, opts)
    }

    /// Indexes an in-memory map of relative path -> file bytes (useful for tests & embedded assets).
    pub fn from_files(files: BTreeMap<String, Vec<u8>>, opts: SpaOptions) -> Result<Self, String> {
        Self::from_files_with_source("the SPA's file system".to_owned(), files, opts)
    }

    fn from_files_with_source(
        source: String,
        raw_files: BTreeMap<String, Vec<u8>>,
        opts: SpaOptions,
    ) -> Result<Self, String> {
        let assets_dir = if opts.assets_directory.is_empty() {
            "assets".to_owned()
        } else {
            opts.assets_directory
        };
        check_segment(&assets_dir, "the assets directory")?;

        let mut prefix = Vec::new();
        if !opts.prefix.is_empty() && opts.prefix != "/" {
            if !opts.prefix.starts_with('/') {
                return Err(format!("an SPA prefix starts with '/': {:?}", opts.prefix));
            }
            for part in opts.prefix[1..].split('/') {
                check_segment(part, "an SPA prefix segment")?;
                prefix.push(part.to_owned());
            }
        }

        let mut api_prefixes = Vec::new();
        for a in opts.api_prefixes {
            check_segment(&a, "an API prefix")?;
            if !api_prefixes.contains(&a) {
                api_prefixes.push(a);
            }
        }

        let max_files = if opts.max_files == 0 {
            DEFAULT_MAX_FILES
        } else {
            opts.max_files
        };
        let max_bytes = if opts.max_bytes == 0 {
            DEFAULT_MAX_BYTES
        } else {
            opts.max_bytes
        };

        let mut files: HashMap<String, IndexedFile> = HashMap::new();
        let mut total_bytes = 0_usize;
        for (raw_name, bytes) in raw_files {
            let clean_name = raw_name.trim_start_matches('/').to_owned();
            if clean_name.is_empty() || clean_name.split('/').any(|seg| seg.starts_with('.')) {
                continue;
            }
            if files.len() >= max_files {
                return Err(format!(
                    "the SPA has more than {max_files} files (max_files)"
                ));
            }
            total_bytes = total_bytes.saturating_add(bytes.len());
            if total_bytes > max_bytes {
                return Err(format!(
                    "the SPA has more than {max_bytes} bytes (max_bytes)"
                ));
            }
            let ct = content_type(&clean_name);
            let et = strong_etag(&bytes);
            files.insert(
                clean_name,
                IndexedFile {
                    bytes,
                    content_type: ct,
                    etag: et,
                },
            );
        }

        let hashes = files.remove(HASHES_FILE);
        let csp = match opts.csp {
            Some(c) => c,
            None => match hashes {
                Some(h) => {
                    let parsed = parse_hashes(&h.bytes)?;
                    let refs: Vec<&str> = parsed.iter().map(String::as_str).collect();
                    Csp::strict(&refs)?
                }
                None => Csp::strict_default(),
            },
        };

        Ok(Self {
            source,
            prefix,
            api_prefixes,
            assets_directory: assets_dir,
            csp,
            files,
        })
    }

    /// Reports whether `index.html` is present in the index.
    pub fn has_index(&self) -> bool {
        self.files.contains_key("index.html")
    }

    /// Returns the number of indexed files.
    pub fn file_count(&self) -> usize {
        self.files.len()
    }

    /// Returns the mount prefix string (`"/"` or `"/app"`).
    pub fn prefix_text(&self) -> String {
        if self.prefix.is_empty() {
            "/".to_owned()
        } else {
            format!("/{}", self.prefix.join("/"))
        }
    }
}

fn collect_dir(
    root: &Path,
    dir: &Path,
    out: &mut BTreeMap<String, Vec<u8>>,
    max_files: usize,
    max_bytes: usize,
) -> Result<(), String> {
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("cannot read SPA directory {}: {e}", dir.display()))?;
    let mut total: usize = out.values().map(Vec::len).sum();
    for entry in entries {
        let entry = entry.map_err(|e| format!("reading SPA entry: {e}"))?;
        let fname = entry.file_name();
        let Some(name_str) = fname.to_str() else {
            continue;
        };
        if name_str.starts_with('.') {
            continue;
        }
        let ftype = entry
            .file_type()
            .map_err(|e| format!("inspecting SPA entry: {e}"))?;
        if ftype.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ftype.is_dir() {
            collect_dir(root, &path, out, max_files, max_bytes)?;
        } else if ftype.is_file() {
            if out.len() >= max_files {
                return Err(format!("the SPA has more than {max_files} files"));
            }
            let bytes = fs::read(&path).map_err(|e| format!("reading {}: {e}", path.display()))?;
            total = total.saturating_add(bytes.len());
            if total > max_bytes {
                return Err(format!("the SPA has more than {max_bytes} bytes"));
            }
            let rel = path
                .strip_prefix(root)
                .map_err(|e| format!("relativizing path: {e}"))?
                .to_string_lossy()
                .replace('\\', "/");
            out.insert(rel, bytes);
        }
    }
    Ok(())
}

fn check_segment(s: &str, what: &str) -> Result<(), String> {
    if !segment_re().is_match(s) || s.starts_with('.') {
        return Err(format!(
            "{what} must be one segment of [A-Za-z0-9._~-] not starting with '.': {s:?}"
        ));
    }
    Ok(())
}

fn parse_hashes(bytes: &[u8]) -> Result<Vec<String>, String> {
    let doc: HashesDoc =
        serde_json::from_slice(bytes).map_err(|e| format!("invalid {HASHES_FILE}: {e}"))?;
    let Some(hashes) = doc.script_hashes else {
        return Err(format!(
            "{HASHES_FILE} must be {{\"scriptHashes\": [\"sha256-...\"]}}"
        ));
    };
    for h in &hashes {
        if !hash_re().is_match(h) {
            return Err(format!(
                "{HASHES_FILE}: {h:?} is not a sha256-, sha384- or sha512- hash"
            ));
        }
    }
    Ok(hashes)
}

/// Summary of a registered route passed to [`MountedSpa::mount`].
#[derive(Debug, Clone)]
pub struct RouteSummary {
    /// HTTP method (`GET`, `POST`, ...).
    pub method: String,
    /// Pattern text (`"/api/v1/orders"`).
    pub pattern: String,
    /// Path segments (`["api", "v1", "orders"]` or `[""]` for `"/"`).
    pub segments: Vec<String>,
    /// Module that registered this route.
    pub registrant: String,
}

impl RouteSummary {
    fn is_param(&self, idx: usize) -> bool {
        self.segments
            .get(idx)
            .is_some_and(|s| s.starts_with('{') && s.ends_with('}'))
    }
}

/// A validated, mounted SPA fallback handler.
#[derive(Debug, Clone)]
pub struct MountedSpa {
    spa: Spa,
    api_prefixes: BTreeSet<String>,
    not_built: bool,
    headers: Vec<(&'static str, String)>,
}

impl MountedSpa {
    /// Checks the SPA against the route table and `APP_ENV`, returning either the mounted handler
    /// and startup log line or all discovered startup problems.
    pub fn mount(
        spa: Spa,
        registrant: &str,
        routes: &[RouteSummary],
        environment: &str,
    ) -> Result<(Self, String), Vec<String>> {
        let mut problems = Vec::new();
        let mut not_built = false;
        if !spa.has_index() {
            if environment == "local" || environment == "test" {
                tracing::warn!(environment, "SPA not built: run the web build; serving 404");
                not_built = true;
            } else {
                let env = if environment.is_empty() {
                    "unknown"
                } else {
                    environment
                };
                problems.push(format!(
                    "SPA not built: no index.html in {} (APP_ENV {env}); run the web build before packaging. Only APP_ENV local or test start without it",
                    spa.source
                ));
            }
        }

        let mut origin: BTreeMap<String, String> = BTreeMap::new();
        for always in ["api", "auth"] {
            origin
                .entry(always.to_owned())
                .or_insert_with(|| "always an API prefix".to_owned());
        }
        for p in &spa.api_prefixes {
            origin
                .entry(p.clone())
                .or_insert_with(|| format!("api_prefixes (module '{registrant}')"));
        }

        let k = spa.prefix.len();
        for r in routes {
            if r.segments.len() < k || !covers(r, &spa.prefix) {
                continue;
            }
            let route_desc = format!("{} {} (module '{}')", r.method, r.pattern, r.registrant);
            let at_prefix =
                r.segments.len() == k || (r.segments.len() == k + 1 && r.segments[k].is_empty());
            if at_prefix {
                problems.push(format!(
                    "route {route_desc} shadows the SPA's index.html at {} (module '{registrant}'); move the route under an API prefix",
                    spa.prefix_text()
                ));
            } else if r.is_param(k) {
                problems.push(format!(
                    "route {route_desc} has a parameter as its first segment under the SPA's prefix {}: every first segment would be an API prefix",
                    spa.prefix_text()
                ));
            } else {
                origin
                    .entry(r.segments[k].clone())
                    .or_insert_with(|| format!("route {route_desc}"));
            }
        }

        let mut first_segments: BTreeSet<String> = BTreeSet::new();
        for name in spa.files.keys() {
            let head = name.split('/').next().unwrap_or(name);
            first_segments.insert(head.to_owned());
        }
        let where_prefix = if spa.prefix.is_empty() {
            "/".to_owned()
        } else {
            format!("{}/", spa.prefix_text())
        };
        for (p, from) in &origin {
            if first_segments.contains(p) {
                problems.push(format!(
                    "API prefix '{p}' ({from}) hides the SPA's files under {where_prefix}{p}: every one of them would answer the JSON 404"
                ));
            }
        }

        if !problems.is_empty() {
            return Err(problems);
        }

        let api_prefixes: BTreeSet<String> = origin.into_keys().collect();
        let mut headers = vec![
            ("X-Content-Type-Options", "nosniff".to_owned()),
            ("Referrer-Policy", "same-origin".to_owned()),
            ("X-Frame-Options", "DENY".to_owned()),
            ("Content-Security-Policy", spa.csp.as_str().to_owned()),
        ];
        if spa.csp.is_strict() {
            headers.push(("Cross-Origin-Opener-Policy", "same-origin".to_owned()));
            headers.push((
                "Permissions-Policy",
                "camera=(), microphone=(), geolocation=()".to_owned(),
            ));
        }

        let status = if not_built {
            "not built".to_owned()
        } else {
            format!("{} files", spa.files.len())
        };
        let api_list: Vec<&str> = api_prefixes.iter().map(String::as_str).collect();
        let line = format!(
            "SPA {} ({registrant}): {status}, API prefixes {}",
            spa.prefix_text(),
            api_list.join(", ")
        );
        Ok((
            Self {
                spa,
                api_prefixes,
                not_built,
                headers,
            },
            line,
        ))
    }

    /// Returns the sorted API prefixes reserved by this SPA mount.
    pub fn api_prefixes(&self) -> Vec<String> {
        self.api_prefixes.iter().cloned().collect()
    }

    /// Answers an unmatched request according to the 8 rules of `static-assets-and-spa.md`.
    ///
    /// Returns `None` if `segments` is outside the SPA prefix (letting the router send its normal
    /// 404), or `Some((response, route_label))`.
    pub fn answer(
        &self,
        method: &Method,
        segments: &[String],
        if_none_match: &[String],
    ) -> Option<(Response<Body>, Option<&'static str>)> {
        let prefix = &self.spa.prefix;
        // 1. Outside prefix -> router's own 404.
        if segments.len() < prefix.len() {
            return None;
        }
        for (a, b) in segments.iter().zip(prefix.iter()) {
            if a != b {
                return None;
            }
        }
        let rest = &segments[prefix.len()..];
        let is_root = rest.is_empty() || (rest.len() == 1 && rest[0].is_empty());

        // 2. API prefix -> JSON 404 with security headers & Cache-Control: no-store, no "(spa)" label.
        if !is_root && self.api_prefixes.contains(&rest[0]) {
            return Some((self.not_found_response(method), None));
        }

        if self.not_built {
            let mut b = self.base_builder(StatusCode::NOT_FOUND);
            b = b
                .header(CACHE_CONTROL, "no-store")
                .header(CONTENT_TYPE, "text/plain; charset=utf-8")
                .header(CONTENT_LENGTH, NOT_BUILT_TEXT.len().to_string());
            let body = if method == Method::HEAD {
                Body::empty()
            } else {
                Body::from(NOT_BUILT_TEXT)
            };
            return Some((
                b.body(body)
                    .unwrap_or_else(|_| Response::new(Body::empty())),
                Some("(spa)"),
            ));
        }

        // 3. Only GET and HEAD.
        if method != Method::GET && method != Method::HEAD {
            let body_bytes = error_envelope_bytes(
                "METHOD_NOT_ALLOWED",
                "method not allowed for this path",
                &[],
            );
            let mut b = self.base_builder(StatusCode::METHOD_NOT_ALLOWED);
            b = b
                .header(CACHE_CONTROL, "no-store")
                .header(ALLOW, "GET, HEAD")
                .header(CONTENT_TYPE, "application/json")
                .header(CONTENT_LENGTH, body_bytes.len().to_string());
            return Some((
                b.body(Body::from(body_bytes))
                    .unwrap_or_else(|_| Response::new(Body::empty())),
                Some("(spa)"),
            ));
        }

        // 4. Unclean paths never reach index.html.
        if !is_root && !is_clean(rest) {
            return Some((self.not_found_response(method), Some("(spa)")));
        }

        let Some(index) = self.spa.files.get("index.html") else {
            return Some((self.not_found_response(method), Some("(spa)")));
        };

        // 5. Prefix root or /index.html.
        if is_root || (rest.len() == 1 && rest[0] == "index.html") {
            return Some((
                self.serve_file(method, index, "no-cache", if_none_match),
                Some("(spa)"),
            ));
        }

        // 6. Indexed file.
        let joined = rest.join("/");
        if let Some(f) = self.spa.files.get(&joined) {
            let cache = if rest.len() > 1 && rest[0] == self.spa.assets_directory {
                IMMUTABLE_CACHE
            } else {
                "no-cache"
            };
            return Some((
                self.serve_file(method, f, cache, if_none_match),
                Some("(spa)"),
            ));
        }

        // 7. Missing asset -> 404.
        if rest[0] == self.spa.assets_directory
            || rest.last().is_some_and(|last| is_asset_extension(last))
        {
            return Some((self.not_found_response(method), Some("(spa)")));
        }

        // 8. Client-side route -> index.html.
        Some((
            self.serve_file(method, index, "no-cache", if_none_match),
            Some("(spa)"),
        ))
    }

    fn base_builder(&self, status: StatusCode) -> ResponseBuilder {
        let mut b = Response::builder().status(status);
        for (k, v) in &self.headers {
            if let Ok(name) = HeaderName::from_bytes(k.as_bytes())
                && let Ok(val) = HeaderValue::from_str(v)
            {
                b = b.header(name, val);
            }
        }
        b
    }

    fn not_found_response(&self, method: &Method) -> Response<Body> {
        let bytes = error_envelope_bytes("NOT_FOUND", "no route for this path", &[]);
        let b = self
            .base_builder(StatusCode::NOT_FOUND)
            .header(CACHE_CONTROL, "no-store")
            .header(CONTENT_TYPE, "application/json")
            .header(CONTENT_LENGTH, bytes.len().to_string());
        let body = if method == Method::HEAD {
            Body::empty()
        } else {
            Body::from(bytes)
        };
        b.body(body)
            .unwrap_or_else(|_| Response::new(Body::empty()))
    }

    fn serve_file(
        &self,
        method: &Method,
        file: &IndexedFile,
        cache_control: &str,
        if_none_match: &[String],
    ) -> Response<Body> {
        if etag_matches(if_none_match, &file.etag) {
            return self
                .base_builder(StatusCode::NOT_MODIFIED)
                .header(CACHE_CONTROL, cache_control)
                .header(ETAG, &file.etag)
                .body(Body::empty())
                .unwrap_or_else(|_| Response::new(Body::empty()));
        }
        let b = self
            .base_builder(StatusCode::OK)
            .header(CACHE_CONTROL, cache_control)
            .header(ETAG, &file.etag)
            .header(CONTENT_TYPE, file.content_type)
            .header(CONTENT_LENGTH, file.bytes.len().to_string());
        let body = if method == Method::HEAD {
            Body::empty()
        } else {
            Body::from(file.bytes.clone())
        };
        b.body(body)
            .unwrap_or_else(|_| Response::new(Body::empty()))
    }
}

fn covers(r: &RouteSummary, prefix: &[String]) -> bool {
    for (i, p) in prefix.iter().enumerate() {
        if !r.is_param(i) && r.segments[i] != *p {
            return false;
        }
    }
    true
}

fn is_clean(segments: &[String]) -> bool {
    for s in segments {
        if s.is_empty() || s.starts_with('.') {
            return false;
        }
        if s.bytes()
            .any(|b| b == b'\\' || b == b'/' || b < 0x20 || b == 0x7f)
        {
            return false;
        }
    }
    true
}

fn etag_matches(values: &[String], etag: &str) -> bool {
    for v in values {
        for part in v.split(',') {
            let tag = part.trim();
            if tag == "*" {
                return true;
            }
            let stripped = tag.strip_prefix("W/").unwrap_or(tag);
            if stripped == etag {
                return true;
            }
        }
    }
    false
}

/// Extracts `If-None-Match` header values from an HTTP header map.
pub fn extract_if_none_match(headers: &http::HeaderMap) -> Vec<String> {
    headers
        .get_all(IF_NONE_MATCH)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .map(ToOwned::to_owned)
        .collect()
}

fn strong_etag(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    format!("\"{}\"", hex::encode(&digest[..16]))
}

fn extension(name: &str) -> Option<String> {
    let slash = name.rfind('/').map_or(0, |i| i + 1);
    let dot = name.rfind('.')?;
    if dot < slash {
        return None;
    }
    Some(name[dot..].to_ascii_lowercase())
}

fn content_type(name: &str) -> &'static str {
    match extension(name).as_deref() {
        Some(".html" | ".htm") => "text/html; charset=utf-8",
        Some(".js" | ".mjs" | ".cjs") => "text/javascript; charset=utf-8",
        Some(".css") => "text/css; charset=utf-8",
        Some(".json" | ".map") => "application/json",
        Some(".webmanifest") => "application/manifest+json",
        Some(".txt") => "text/plain; charset=utf-8",
        Some(".xml") => "application/xml",
        Some(".wasm") => "application/wasm",
        Some(".svg") => "image/svg+xml",
        Some(".png") => "image/png",
        Some(".jpg" | ".jpeg") => "image/jpeg",
        Some(".gif") => "image/gif",
        Some(".webp") => "image/webp",
        Some(".avif") => "image/avif",
        Some(".bmp") => "image/bmp",
        Some(".ico") => "image/x-icon",
        Some(".woff") => "font/woff",
        Some(".woff2") => "font/woff2",
        Some(".ttf") => "font/ttf",
        Some(".otf") => "font/otf",
        Some(".eot") => "application/vnd.ms-fontobject",
        _ => "application/octet-stream",
    }
}

fn is_asset_extension(segment: &str) -> bool {
    content_type(segment) != "application/octet-stream"
}
