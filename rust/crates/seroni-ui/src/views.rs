//! Page rendering (`Views`), Content-Security-Policy generation, flash cookies (`fw_flash`),
//! and Datastar `#fw-page` fragment morphing (`docs/contracts/server-rendered-ui.md` sections 5–10).

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::body::Body;
use http::header::{
    ALLOW, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, COOKIE, ETAG, IF_NONE_MATCH, LOCATION,
    SET_COOKIE,
};
use http::{HeaderMap, HeaderValue, Method, Response, StatusCode};
use seroni_core::Context;
use seroni_http::{Request, RouteOptions, Router};
use seroni_i18n::{LocaleConfig, LocaleResolver};
use thiserror::Error;
use url::form_urlencoded;

use crate::assets::{Assets, PUSH_SCRIPT, SPRITE_ALIAS_PATH, matches_etag};
use crate::ds::{
    DatastarError, PatchOptions, SignalsOptions, format_patch_elements, format_patch_signals,
    format_redirect, is_datastar, is_local_path, sse_response,
};
use crate::html::{Html, HtmlBuf, RenderCtx, escape_html};
use crate::kit::appshell::{
    AppShellProps, app_shell, html_attrs, nav_open_from_headers, nav_scroll_from_headers,
    shell_html_attrs, sidebar_collapsed_from_headers,
};
use crate::kit::push::{loopback_push_gateway_origin, push_gateway_origin};
use crate::kit::theme::{theme_from_headers, theme_html_attrs};
use crate::theme::{CLIENT_THEME_FILE_NAME, ClientTheme, ThemeError, check_file, css_version};

/// Cookie carrying a flash message key across a 303 redirect (contract section 9).
pub const FLASH_COOKIE: &str = "fw_flash";

/// Default query parameter name carrying the return URL on login redirect.
pub const DEFAULT_LOGIN_PARAM: &str = "returnTo";

const FLASH_MAX_AGE_SECS: i64 = 60;

/// Errors returned by [`Views`] configuration or rendering.
#[derive(Debug, Error)]
pub enum ViewsError {
    /// Invalid CSP script hash or image source.
    #[error("views: {0}")]
    InvalidCsp(String),
    /// Invalid or unregistered flash key.
    #[error("views: {0}")]
    InvalidFlash(String),
    /// Invalid stylesheet asset name or login path/parameter.
    #[error("views: {0}")]
    Config(String),
    /// Invalid application theme asset or CSS syntax.
    #[error("views: theme {name}: {source}")]
    InvalidTheme {
        /// Asset name of the rejected theme file.
        name: String,
        /// Underlying theme validation failure.
        #[source]
        source: ThemeError,
    },
    /// Datastar SSE formatting or redirect error.
    #[error(transparent)]
    Datastar(#[from] DatastarError),
}

/// Visual kind of a flash message.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum FlashKind {
    /// Neutral informational flash.
    #[default]
    Info,
    /// Success confirmation flash.
    Success,
    /// Warning flash.
    Warn,
    /// Error flash.
    Error,
}

impl FlashKind {
    /// Wire / kit variant string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Info => "info",
            Self::Success => "success",
            Self::Warn => "warn",
            Self::Error => "error",
        }
    }
}

/// One registered flash message (referenced by key in `fw_flash` cookie).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Flash {
    /// Visual severity (`info`, `success`, `warn`, `error`).
    pub kind: FlashKind,
    /// Short summary line.
    pub summary: String,
    /// Optional detail text.
    pub detail: String,
}

impl Flash {
    /// Creates a new flash message.
    #[must_use]
    pub fn new(kind: FlashKind, summary: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            kind,
            summary: summary.into(),
            detail: detail.into(),
        }
    }
}

/// Generates the server-rendered UI Content-Security-Policy (contract section 6 rule 1).
///
/// # Errors
///
/// Returns [`ViewsError::InvalidCsp`] if any script hash is malformed.
pub fn csp(script_hashes: &[&str]) -> Result<String, ViewsError> {
    csp_with_image_sources(script_hashes, &[])
}

/// Generates the server-rendered UI Content-Security-Policy with optional extra HTTPS image
/// origins (contract section 6 rule 1, amended 2026-11-12).
///
/// # Errors
///
/// Returns [`ViewsError::InvalidCsp`] if any script hash or image source is invalid.
pub fn csp_with_image_sources(
    script_hashes: &[&str],
    image_sources: &[&str],
) -> Result<String, ViewsError> {
    csp_with_sources(script_hashes, image_sources, &[])
}

/// [`csp_with_image_sources`] with extra connect sources after `connect-src 'self'` (contract
/// section 6 rule 1, amended 2026-12-18): the origins a script of the page may send requests to,
/// for example the platform's push gateway, which the `<fc-push>` element listens at:
///
/// ```text
/// connect-src 'self' https://platform.example.com
/// ```
///
/// A connect source follows the rule of an image source, to the letter: an `https` origin, one
/// optional leading wildcard label, a port of 1 to 65535, nothing after the authority, ASCII upper
/// case lowered, duplicates collapsed to the first, the given order kept, anything else an error.
/// With no connect sources the policy is exactly [`csp_with_image_sources`]'s.
///
/// # Errors
///
/// Returns [`ViewsError::InvalidCsp`] if any script hash, image source or connect source is
/// invalid.
pub fn csp_with_sources(
    script_hashes: &[&str],
    image_sources: &[&str],
    connect_sources: &[&str],
) -> Result<String, ViewsError> {
    csp_with_connects(script_hashes, image_sources, connect_sources, false)
}

/// [`csp_with_sources`] that also takes a plain-`http` loopback connect source, for local
/// development (contract section 6 rule 1, amended 2026-12-18): `http://localhost` or
/// `http://127.0.0.1` with an optional port of 1 to 65535 and nothing after
/// (`^http://(localhost|127\.0\.0\.1)(:[1-9][0-9]{0,4})?$` after ASCII upper case is lowered).
/// The application's wiring chooses it from its environment, for `local` and `test` only, as it
/// does the plain-HTTP cookie option; this crate never reads the environment. Every other
/// plain-`http` source is still refused: another host, a wildcard, a path, and `http://[::1]` (a
/// policy cannot name an IPv6 address). An image source is never plain `http`.
///
/// # Errors
///
/// As [`csp_with_sources`].
pub fn csp_with_loopback_sources(
    script_hashes: &[&str],
    image_sources: &[&str],
    connect_sources: &[&str],
) -> Result<String, ViewsError> {
    csp_with_connects(script_hashes, image_sources, connect_sources, true)
}

fn csp_with_connects(
    script_hashes: &[&str],
    image_sources: &[&str],
    connect_sources: &[&str],
    allow_loopback: bool,
) -> Result<String, ViewsError> {
    let connect = connect_sources
        .iter()
        .map(|raw| validate_connect_source(raw, allow_loopback))
        .collect::<Result<Vec<_>, _>>()?;
    build_csp(script_hashes, image_sources, &connect)
}

/// The island scripts that write a `<style>` element: `CodeMirror` for its layout and Mermaid into its
/// drawing. Without it the editor has no form and a diagram is black shapes.
const STYLE_SCRIPTS: [&str; 2] = ["fc-code-editor.js", "fc-diagram.js"];

/// The policy of documents that load one of [`STYLE_SCRIPTS`] (contract section 6 rule 1, amended
/// 2026-12-24): `style-src` also takes `'unsafe-inline'`, and nothing else changes.
fn with_inline_styles(policy: &str) -> String {
    policy.replace("; style-src 'self';", "; style-src 'self' 'unsafe-inline';")
}

/// The policy over connect sources that are already checked.
fn build_csp(
    script_hashes: &[&str],
    image_sources: &[&str],
    connect_sources: &[String],
) -> Result<String, ViewsError> {
    let mut script = String::from("script-src 'self' 'unsafe-eval'");
    for hash in script_hashes {
        if !is_valid_script_hash(hash) {
            return Err(ViewsError::InvalidCsp(
                "a script hash must be sha256-, sha384- or sha512- followed by base64, without quotes"
                    .to_owned(),
            ));
        }
        script.push_str(" '");
        script.push_str(hash);
        script.push('\'');
    }

    let mut img = String::from("img-src 'self' data:");
    let mut seen: Vec<String> = Vec::new();
    for raw in image_sources {
        let norm = validate_source("image", raw)?;
        if !seen.contains(&norm) {
            img.push(' ');
            img.push_str(&norm);
            seen.push(norm);
        }
    }

    let mut connect = String::from("connect-src 'self'");
    let mut seen: Vec<&String> = Vec::new();
    for src in connect_sources {
        if !seen.contains(&src) {
            connect.push(' ');
            connect.push_str(src);
            seen.push(src);
        }
    }

    Ok(format!(
        "default-src 'self'; {script}; style-src 'self'; style-src-attr 'unsafe-inline'; {img}; \
         font-src 'self'; {connect}; frame-ancestors 'none'; base-uri 'none'; \
         form-action 'self'; object-src 'none'"
    ))
}

/// Checks the gateway of [`ViewsConfig::with_push_gateway`] by the table of contract section 21
/// rule 6: its origin and whether it is a plain-`http` loopback one, or `None` for no gateway (one
/// warning).
fn check_push_gateway(url: &str, environment: &str) -> Result<Option<(String, bool)>, ViewsError> {
    const SHAPE: &str = "the push gateway must be https://host[:port] followed by path segments, for example https://platform.example.com/api";
    let local = matches!(environment, "local" | "test");
    if let Some(origin) = push_gateway_origin(url) {
        return Ok(Some((origin, false)));
    }
    if let Some(origin) = loopback_push_gateway_origin(url) {
        if local {
            return Ok(Some((origin, true)));
        }
        return Err(ViewsError::Config(format!(
            "a plain-http push gateway on a loopback host is for the local and test environments only; {SHAPE}"
        )));
    }
    if local
        && let Some(rest) = url.strip_prefix("http://")
        && push_gateway_origin(&format!("https://{rest}")).is_some()
    {
        tracing::warn!(
            "ui: the push gateway is plain http on a host that is not localhost or 127.0.0.1, which the page policy does not allow; pages use the polling bridge"
        );
        return Ok(None);
    }
    if local {
        return Err(ViewsError::Config(format!(
            "{SHAPE}, or in local and test http://localhost[:port] or http://127.0.0.1[:port] followed by path segments (write [::1] as localhost)"
        )));
    }
    Err(ViewsError::Config(SHAPE.to_owned()))
}

fn is_valid_script_hash(h: &str) -> bool {
    let Some(rest) = h
        .strip_prefix("sha256-")
        .or_else(|| h.strip_prefix("sha384-"))
        .or_else(|| h.strip_prefix("sha512-"))
    else {
        return false;
    };
    let trimmed = rest.trim_end_matches('=');
    let pad = rest.len() - trimmed.len();
    pad <= 2
        && !trimmed.is_empty()
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
}

/// Checks one extra connect source: [`validate_source`], or with `allow_loopback` a plain-`http`
/// loopback origin.
fn validate_connect_source(raw: &str, allow_loopback: bool) -> Result<String, ViewsError> {
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("http://") {
        let loopback = loopback_origin(&lower);
        if loopback && allow_loopback {
            return Ok(lower);
        }
        if loopback {
            return Err(ViewsError::InvalidCsp(format!(
                "connect source {raw:?} is plain http on a loopback host, which is taken only with the loopback option, for the local or test environment; otherwise it must be an https origin"
            )));
        }
    }
    validate_source("connect", raw)
}

/// `^http://(localhost|127\.0\.0\.1)(:[1-9][0-9]{0,4})?$`, a port at most 65535.
fn loopback_origin(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("http://") else {
        return false;
    };
    let (host, port) = rest
        .split_once(':')
        .map_or((rest, None), |(h, p)| (h, Some(p)));
    matches!(host, "localhost" | "127.0.0.1")
        && port.is_none_or(|p| {
            !p.is_empty()
                && p.len() <= 5
                && !p.starts_with('0')
                && p.bytes().all(|b| b.is_ascii_digit())
                && p.parse::<u32>().is_ok_and(|n| n <= 65535)
        })
}

/// Checks one extra image or connect source and returns it lower-cased; `kind` names it in an
/// error.
fn validate_source(kind: &str, raw: &str) -> Result<String, ViewsError> {
    let lower: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_uppercase() {
                c.to_ascii_lowercase()
            } else {
                c
            }
        })
        .collect();
    let Some(rest) = lower.strip_prefix("https://") else {
        return Err(ViewsError::InvalidCsp(format!(
            "{kind} source {raw:?} must be an https origin (https://host or https://host:port)"
        )));
    };
    let (host_part, port_part) = match rest.rsplit_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (rest, None),
    };
    if let Some(p) = port_part
        && (p.is_empty()
            || p.starts_with('0')
            || p.len() > 5
            || !p.bytes().all(|b| b.is_ascii_digit())
            || p.parse::<u32>().ok().is_none_or(|n| n == 0 || n > 65535))
    {
        return Err(ViewsError::InvalidCsp(format!(
            "{kind} source {raw:?} has invalid port"
        )));
    }
    let host = host_part.strip_prefix("*.").unwrap_or(host_part);
    let valid_host = !host.is_empty()
        && host.split('.').all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        });
    if !valid_host {
        return Err(ViewsError::InvalidCsp(format!(
            "{kind} source {raw:?} must be an https origin, optionally with one leading wildcard label"
        )));
    }
    Ok(lower)
}

/// Validates a flash cookie key (`[a-z0-9-]{1,64}`).
#[must_use]
pub fn is_valid_flash_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Builder for collecting Datastar SSE patches in a single handler response.
#[derive(Debug, Default)]
pub struct Patches {
    frames: String,
}

impl Patches {
    /// Creates an empty patch collector.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            frames: String::new(),
        }
    }

    /// Appends a `datastar-patch-elements` morph patch with custom options.
    ///
    /// # Errors
    ///
    /// Returns [`DatastarError`] if patch options or markup are invalid.
    pub fn patch(&mut self, html: &Html, opts: &PatchOptions) -> Result<&mut Self, DatastarError> {
        let frame = format_patch_elements(html.as_str(), opts)?;
        self.frames.push_str(&frame);
        Ok(self)
    }

    /// Morphs an element by id (`mode: outer`).
    ///
    /// # Errors
    ///
    /// Returns [`DatastarError`] if `html` is blank.
    pub fn outer(&mut self, html: &Html) -> Result<&mut Self, DatastarError> {
        self.patch(html, &PatchOptions::default())
    }

    /// Replaces children of `selector` (`mode: inner`).
    ///
    /// # Errors
    ///
    /// Returns [`DatastarError`] if `selector` or `html` is invalid.
    pub fn inner(&mut self, selector: &str, html: &Html) -> Result<&mut Self, DatastarError> {
        self.patch(html, &PatchOptions::inner(selector))
    }

    /// Appends `html` inside `selector` (`mode: append`).
    ///
    /// # Errors
    ///
    /// Returns [`DatastarError`] if `selector` or `html` is invalid.
    pub fn append(&mut self, selector: &str, html: &Html) -> Result<&mut Self, DatastarError> {
        self.patch(html, &PatchOptions::append(selector))
    }

    /// Replaces `selector` without morphing (`mode: replace`).
    ///
    /// # Errors
    ///
    /// Returns [`DatastarError`] if `selector` or `html` is invalid.
    pub fn replace(&mut self, selector: &str, html: &Html) -> Result<&mut Self, DatastarError> {
        self.patch(html, &PatchOptions::replace(selector))
    }

    /// Removes elements matching `selector`.
    ///
    /// # Errors
    ///
    /// Returns [`DatastarError`] if `selector` is invalid.
    pub fn remove(&mut self, selector: &str) -> Result<&mut Self, DatastarError> {
        let frame = format_patch_elements("", &PatchOptions::remove(selector))?;
        self.frames.push_str(&frame);
        Ok(self)
    }

    /// Patches Datastar client signals.
    ///
    /// # Errors
    ///
    /// Returns [`DatastarError`] if signal encoding fails.
    pub fn signals(
        &mut self,
        signals: &serde_json::Value,
        opts: &SignalsOptions,
    ) -> Result<&mut Self, DatastarError> {
        let frame = format_patch_signals(signals, opts)?;
        self.frames.push_str(&frame);
        Ok(self)
    }

    /// Appends a Datastar client redirect to a validated local `path`.
    ///
    /// # Errors
    ///
    /// Returns [`DatastarError::UnsafeRedirect`] if `path` is not local.
    pub fn redirect(&mut self, path: &str) -> Result<&mut Self, DatastarError> {
        let frame = format_redirect(path)?;
        self.frames.push_str(&frame);
        Ok(self)
    }

    /// Appends a flash message into `#fw-flash-stack`.
    ///
    /// # Errors
    ///
    /// Returns [`DatastarError`] if formatting fails.
    pub fn flash(&mut self, flash: &Flash) -> Result<&mut Self, DatastarError> {
        let html = render_flash_item(flash);
        self.append("#fw-flash-stack", &html)
    }

    /// Consumes collected patches and returns the buffered SSE frames.
    #[must_use]
    pub fn into_string(self) -> String {
        self.frames
    }
}

/// Callback building [`AppShellProps`] for a request's headers when shell wrapping is enabled.
pub type ShellBuilder = Arc<dyn Fn(&HeaderMap) -> AppShellProps + Send + Sync>;

/// Callback resolving a client's [`ClientTheme`] override from the authenticated request
/// [`Context`] (contract section 18 rule 9). Returning `Ok(ClientTheme::default())` means
/// "no override".
pub type ClientThemeSource = Arc<dyn Fn(&Context) -> Result<ClientTheme, String> + Send + Sync>;

/// Callback invoked when resolving or validating a client's theme fails (contract section 18
/// rule 11). The message never contains rejected token or brand values.
pub type ClientThemeReporter = Arc<dyn Fn(&str) + Send + Sync>;

/// Configuration for [`Views`].
pub struct ViewsConfig {
    /// Suffix appended to every page title (e.g. `" - Orders"`).
    pub title_suffix: String,
    /// Additional CSS asset names linked after `kit.css` (and after [`Self::theme`] if set).
    pub stylesheets: Vec<String>,
    /// Optional application theme CSS asset name, validated with [`check_file`] at build time
    /// and linked right after `kit.css` (contract section 18 rules 7 and 8).
    pub theme: Option<String>,
    /// Optional app shell builder wrapping rendered documents in [`app_shell`].
    pub shell: Option<ShellBuilder>,
    /// Optional per-client theme override source resolved from request [`Context`]
    /// (contract section 18 rules 9–12).
    pub client_theme: Option<ClientThemeSource>,
    /// Optional reporter invoked when [`Self::client_theme`] errors or returns a refused override.
    pub client_theme_reporter: Option<ClientThemeReporter>,
    /// Optional login path for 401 session-expired redirects.
    pub login_path: Option<String>,
    /// Query parameter carrying the return URL (defaults to `"returnTo"`).
    pub login_param: String,
    /// Optional CSP inline script hashes (`sha256-...`).
    pub script_hashes: Vec<String>,
    /// Optional extra HTTPS image origins for CSP `img-src`.
    pub image_sources: Vec<String>,
    /// Optional extra HTTPS origins for CSP `connect-src` (contract section 6 rule 1, amended
    /// 2026-12-18); see [`Self::with_connect_sources`].
    pub connect_sources: Vec<String>,
    /// Also take plain-`http` loopback connect sources; see [`Self::with_loopback_connect_sources`].
    pub loopback_connect_sources: bool,
    /// Island scripts every document loads, by asset name, after Datastar; see
    /// [`Self::with_document_scripts`].
    pub document_scripts: Vec<String>,
    /// The platform's push gateway and the environment it was given for; see
    /// [`Self::with_push_gateway`].
    pub push_gateway: Option<(String, String)>,
    /// Registered flash messages keyed by `[a-z0-9-]{1,64}`.
    pub flashes: BTreeMap<String, Flash>,
    /// Allow non-`Secure` flash cookies on plain HTTP (local/test only).
    pub plain_http_cookies: bool,
    /// Optional locale resolution configuration.
    pub locales: Option<LocaleConfig>,
}

impl Default for ViewsConfig {
    fn default() -> Self {
        Self {
            title_suffix: String::new(),
            stylesheets: Vec::new(),
            theme: None,
            shell: None,
            client_theme: None,
            client_theme_reporter: None,
            login_path: None,
            login_param: DEFAULT_LOGIN_PARAM.to_owned(),
            script_hashes: Vec::new(),
            image_sources: Vec::new(),
            connect_sources: Vec::new(),
            loopback_connect_sources: false,
            document_scripts: Vec::new(),
            push_gateway: None,
            flashes: BTreeMap::new(),
            plain_http_cookies: false,
            locales: None,
        }
    }
}

impl ViewsConfig {
    /// Configures the application's CSS theme asset (validated by [`check_file`] at [`Views::new`]
    /// and linked immediately after `kit.css`, before any further [`Self::stylesheets`]).
    #[must_use]
    pub fn with_theme(mut self, name: impl Into<String>) -> Self {
        self.theme = Some(name.into());
        self
    }

    /// Appends additional CSS asset names to link after `kit.css` and [`Self::theme`].
    #[must_use]
    pub fn with_stylesheets(mut self, names: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.stylesheets.extend(names.into_iter().map(Into::into));
        self
    }

    /// Adds extra connect sources to the page policy: each is added to `connect-src` after
    /// `'self'`, in order, a duplicate kept once (contract section 6 rule 1, amended 2026-12-18).
    /// A source follows the rule of an image source; anything else fails [`Views::new`] (see
    /// [`csp_with_sources`]). [`Self::with_push_gateway`] adds the gateway's origin itself.
    #[must_use]
    pub fn with_connect_sources(
        mut self,
        sources: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        self.connect_sources
            .extend(sources.into_iter().map(Into::into));
        self
    }

    /// Lets the page policy take a plain-`http` loopback connect source (`http://localhost[:port]`
    /// or `http://127.0.0.1[:port]`), for a platform on the developer's own machine (contract
    /// section 6 rule 1, amended 2026-12-18). Set it from the environment, for `local` and `test`
    /// only, as the plain-HTTP cookie option is; this crate never reads the environment. Without
    /// it such a source is refused. [`Self::with_push_gateway`] sets it itself when it accepts a
    /// loopback gateway.
    #[must_use]
    pub const fn with_loopback_connect_sources(mut self) -> Self {
        self.loopback_connect_sources = true;
        self
    }

    /// Lists island scripts that every document loads, by asset name, after Datastar: for an
    /// element a patch may add to any page. [`Self::with_push_gateway`] lists `fc-push.js` this
    /// way. Only the assets' JavaScript files can be named; anything else fails [`Views::new`].
    #[must_use]
    pub fn with_document_scripts(
        mut self,
        names: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        self.document_scripts
            .extend(names.into_iter().map(Into::into));
        self
    }

    /// Tells the views where the platform's push gateway is, so pages can update the moment a push
    /// arrives (contract section 21): `base_url` is the gateway's public base URL, `{platform}/api`,
    /// as the browser reaches it (`seroni_logres::PlatformClient::push_base_url` gives the
    /// configured one; this crate does not depend on it, the application passes the value).
    /// [`Views::new`] then checks the URL, adds its origin to `connect-src`, and loads `fc-push.js`
    /// in every document. An empty URL is no gateway: pages stay live through the polling bridge
    /// ([`crate::live_stream`]).
    ///
    /// What [`Views::new`] does with the address depends on `environment` (`APP_ENV`), by the table
    /// of contract section 21 rule 6:
    ///
    /// | Address | `local`, `test` | Any other environment |
    /// |---|---|---|
    /// | `https://...` | the gateway | the gateway |
    /// | plain `http` on `localhost` or `127.0.0.1` | the gateway, with the loopback options set | fails |
    /// | plain `http` on another host, otherwise well-formed | no gateway, one warning | fails |
    /// | anything else, `http://[::1]` included | fails | fails |
    ///
    /// The gateway answers a browser only from an origin in the platform's allowed origins: an
    /// operator adds the service's origin there. Nothing registers it.
    #[must_use]
    pub fn with_push_gateway(
        mut self,
        base_url: impl Into<String>,
        environment: impl Into<String>,
    ) -> Self {
        self.push_gateway = Some((base_url.into(), environment.into()));
        self
    }

    /// Wraps full HTML documents in the kit's [`app_shell`] built from each request's headers.
    #[must_use]
    pub fn with_shell(
        mut self,
        shell: impl Fn(&HeaderMap) -> AppShellProps + Send + Sync + 'static,
    ) -> Self {
        self.shell = Some(Arc::new(shell));
        self
    }

    /// Configures per-client theme overrides resolved from the authenticated request [`Context`]
    /// (contract section 18 rules 9–12).
    #[must_use]
    pub fn with_client_theme(
        mut self,
        source: impl Fn(&Context) -> Result<ClientTheme, String> + Send + Sync + 'static,
    ) -> Self {
        self.client_theme = Some(Arc::new(source));
        self
    }

    /// Sets a callback invoked whenever the client theme source fails or returns a refused
    /// override (contract section 18 rule 11).
    #[must_use]
    pub fn with_client_theme_reporter(
        mut self,
        reporter: impl Fn(&str) + Send + Sync + 'static,
    ) -> Self {
        self.client_theme_reporter = Some(Arc::new(reporter));
        self
    }
}

/// Page renderer answering browser navigations with full HTML5 documents (with CSP & flash stack)
/// and Datastar requests with `#fw-page` morph patches.
pub struct Views {
    assets: Arc<Assets>,
    title_suffix: String,
    stylesheets: Vec<String>,
    shell: Option<ShellBuilder>,
    client_theme: Option<ClientThemeSource>,
    client_theme_reporter: Option<ClientThemeReporter>,
    csp: String,
    document_scripts: Vec<String>,
    push_gateway: String,
    push_loopback: bool,
    flashes: BTreeMap<String, Flash>,
    plain_http_cookies: bool,
    locales: Option<LocaleResolver>,
}

impl Views {
    /// Builds a [`Views`] renderer validating CSP, application theme, stylesheets, flashes, and
    /// login config.
    ///
    /// # Errors
    ///
    /// Returns [`ViewsError`] on invalid configuration or a failing application theme file.
    pub fn new(assets: Arc<Assets>, cfg: ViewsConfig) -> Result<Self, ViewsError> {
        let hashes: Vec<&str> = cfg.script_hashes.iter().map(String::as_str).collect();
        let imgs: Vec<&str> = cfg.image_sources.iter().map(String::as_str).collect();
        let mut loopback = cfg.loopback_connect_sources;
        let mut connects_raw = cfg.connect_sources.clone();
        let mut document_scripts = cfg.document_scripts;
        let mut push_gateway = String::new();
        let mut push_loopback = false;
        if let Some((url, environment)) = &cfg.push_gateway
            && !url.is_empty()
            && let Some((origin, plain_loopback)) = check_push_gateway(url, environment)?
        {
            loopback |= plain_loopback;
            push_loopback = plain_loopback;
            connects_raw.push(origin);
            if !document_scripts.iter().any(|s| s == PUSH_SCRIPT) {
                document_scripts.push(PUSH_SCRIPT.to_owned());
            }
            url.clone_into(&mut push_gateway);
        }
        let connects = connects_raw
            .iter()
            .map(|raw| validate_connect_source(raw, loopback))
            .collect::<Result<Vec<_>, _>>()?;
        // Datastar is always loaded, first; a script named twice is loaded once, in order.
        let mut seen = vec!["datastar.js".to_owned()];
        document_scripts.retain(|s| {
            let fresh = !seen.contains(s);
            if fresh {
                seen.push(s.clone());
            }
            fresh
        });
        for script in &document_scripts {
            if !script.ends_with(".js") || assets.url(script).is_none() {
                return Err(ViewsError::Config(format!(
                    "script {script:?} is not a JavaScript asset"
                )));
            }
        }
        let mut csp = build_csp(&hashes, &imgs, &connects)?;
        if document_scripts
            .iter()
            .any(|s| STYLE_SCRIPTS.contains(&s.as_str()))
        {
            csp = with_inline_styles(&csp);
        }

        for key in cfg.flashes.keys() {
            if !is_valid_flash_key(key) {
                return Err(ViewsError::InvalidFlash(format!(
                    "flash key {key:?} must match [a-z0-9-]{{1,64}}"
                )));
            }
        }

        let mut sheets = vec!["kit.css".to_owned()];

        if let Some(theme_name) = cfg.theme {
            if !theme_name.ends_with(".css") {
                return Err(ViewsError::Config(format!(
                    "theme {theme_name:?} is not a registered CSS asset"
                )));
            }
            let Some(theme_bytes) = assets.bytes(&theme_name) else {
                return Err(ViewsError::Config(format!(
                    "theme {theme_name:?} is not a registered CSS asset"
                )));
            };
            if let Err(source) = check_file(theme_bytes) {
                return Err(ViewsError::InvalidTheme {
                    name: theme_name,
                    source,
                });
            }
            if !sheets.contains(&theme_name) {
                sheets.push(theme_name);
            }
        }

        for s in cfg.stylesheets {
            if !s.ends_with(".css") || assets.url(&s).is_none() {
                return Err(ViewsError::Config(format!(
                    "stylesheet {s:?} is not a registered CSS asset"
                )));
            }
            if !sheets.contains(&s) {
                sheets.push(s);
            }
        }

        if let Some(lp) = &cfg.login_path
            && !is_local_path(lp)
        {
            return Err(ViewsError::Config(format!(
                "login path {lp:?} must be a local path"
            )));
        }

        let locales = cfg.locales.map(LocaleResolver::new);

        Ok(Self {
            assets,
            title_suffix: cfg.title_suffix,
            stylesheets: sheets,
            shell: cfg.shell,
            client_theme: cfg.client_theme,
            client_theme_reporter: cfg.client_theme_reporter,
            csp,
            document_scripts,
            push_gateway,
            push_loopback,
            flashes: cfg.flashes,
            plain_http_cookies: cfg.plain_http_cookies,
            locales,
        })
    }

    /// Returns the computed Content-Security-Policy header value.
    #[must_use]
    pub fn csp_header(&self) -> &str {
        &self.csp
    }

    /// The push gateway's base URL the views were built with
    /// ([`ViewsConfig::with_push_gateway`]); empty when there is none.
    #[must_use]
    pub fn push_gateway(&self) -> &str {
        &self.push_gateway
    }

    /// Whether the push gateway is a plain-`http` loopback one, which the components then render
    /// with `allow_loopback`.
    #[must_use]
    pub const fn push_gateway_is_loopback(&self) -> bool {
        self.push_loopback
    }

    /// Returns the underlying static assets.
    #[must_use]
    pub fn assets(&self) -> &Assets {
        &self.assets
    }

    /// Returns the route path for the per-client override stylesheet
    /// (`"<prefix>client/theme.css"`, default `"/fw-ui/client/theme.css"`).
    #[must_use]
    pub fn client_theme_path(&self) -> String {
        format!("{}{CLIENT_THEME_FILE_NAME}", self.assets.prefix())
    }

    /// Reports whether a per-client theme override source is configured.
    #[must_use]
    pub fn has_client_theme(&self) -> bool {
        self.client_theme.is_some()
    }

    /// Registers the UI static asset routes (`GET`/`HEAD <prefix>{file}` and the Lucide sprite
    /// alias `/icons/lucide-sprite.svg`) on `router`, and — only when [`Self::has_client_theme`]
    /// is `true` — registers `GET`/`HEAD <prefix>client/theme.css` requiring an authenticated
    /// request [`Context`] (contract section 18 rule 10).
    pub fn register_routes(self: &Arc<Self>, router: &mut Router) {
        let asset_pattern = format!("{}{{file}}", self.assets.prefix());
        let asset_opts = RouteOptions {
            registrant: "ui".to_owned(),
            ..RouteOptions::default()
        };
        for method in [Method::GET, Method::HEAD] {
            let assets = Arc::clone(&self.assets);
            router.route(
                method.clone(),
                &asset_pattern,
                Arc::new(move |req: Request| {
                    let assets = Arc::clone(&assets);
                    Box::pin(async move {
                        Ok(assets.serve(
                            &req.method,
                            &req.raw_path,
                            req.query.as_deref(),
                            &req.headers,
                        ))
                    })
                }),
                asset_opts.clone(),
            );
            let assets = Arc::clone(&self.assets);
            router.route(
                method,
                SPRITE_ALIAS_PATH,
                Arc::new(move |req: Request| {
                    let assets = Arc::clone(&assets);
                    Box::pin(async move {
                        Ok(assets.serve(
                            &req.method,
                            &req.raw_path,
                            req.query.as_deref(),
                            &req.headers,
                        ))
                    })
                }),
                asset_opts.clone(),
            );
        }

        if self.has_client_theme() {
            let path = self.client_theme_path();
            let client_opts = RouteOptions {
                require_context: true,
                registrant: "ui".to_owned(),
                ..RouteOptions::default()
            };
            for method in [Method::GET, Method::HEAD] {
                let views = Arc::clone(self);
                router.route(
                    method,
                    &path,
                    Arc::new(move |req: Request| {
                        let views = Arc::clone(&views);
                        Box::pin(async move {
                            Ok(views.serve_client_theme(
                                &req.method,
                                req.query.as_deref(),
                                &req.headers,
                                req.context(),
                            ))
                        })
                    }),
                    client_opts.clone(),
                );
            }
        }
    }

    /// Resolves a [`RenderCtx`] for a request's headers and optional user/tenant locale hints.
    #[must_use]
    pub fn render_ctx(
        &self,
        headers: &HeaderMap,
        user_locale: Option<&str>,
        tenant_locale: Option<&str>,
    ) -> RenderCtx {
        let loc = match &self.locales {
            Some(r) => r.resolve_localizer(user_locale, tenant_locale, headers),
            None => seroni_i18n::Localizer::default(),
        };
        RenderCtx::with_localizer(loc).with_sprite_url(self.assets.sprite_url())
    }

    /// Formats a `Set-Cookie` header value for a registered flash key.
    ///
    /// # Errors
    ///
    /// Returns [`ViewsError::InvalidFlash`] if the key is malformed or unregistered.
    pub fn flash_cookie_header(&self, key: &str, is_https: bool) -> Result<String, ViewsError> {
        if !is_valid_flash_key(key) {
            return Err(ViewsError::InvalidFlash(
                "flash key must match [a-z0-9-]{1,64}".to_owned(),
            ));
        }
        if !self.flashes.contains_key(key) {
            return Err(ViewsError::InvalidFlash(format!(
                "flash key {key:?} is not registered"
            )));
        }
        Ok(format_flash_cookie(
            key,
            FLASH_MAX_AGE_SECS,
            !self.plain_http_cookies || is_https,
        ))
    }

    /// Renders a page response without an authenticated request context:
    /// - For Datastar requests (`Datastar-Request: true`), answers with 200 `text/event-stream`
    ///   morphing `#fw-page`.
    /// - For browser navigations, answers with 200 `text/html; charset=utf-8`, CSP header,
    ///   full HTML5 document, and consumes any `fw_flash` cookie.
    ///
    /// # Errors
    ///
    /// Returns [`ViewsError`] on SSE formatting errors.
    pub fn page(
        &self,
        headers: &HeaderMap,
        title: &str,
        body: &Html,
        ctx: &RenderCtx,
    ) -> Result<Response<Body>, ViewsError> {
        self.page_with_context(headers, None, title, body, ctx)
    }

    /// Renders a page response using an optional authenticated request [`Context`] to resolve
    /// per-client theme overrides and shell branding (contract section 18 rules 9–12).
    ///
    /// When `request_ctx` is `None` or no client theme source is configured, the client theme
    /// source is not called and the document is byte-identical to [`Self::page`].
    ///
    /// # Errors
    ///
    /// Returns [`ViewsError`] on SSE formatting errors.
    pub fn page_with_context(
        &self,
        headers: &HeaderMap,
        request_ctx: Option<&Context>,
        title: &str,
        body: &Html,
        ctx: &RenderCtx,
    ) -> Result<Response<Body>, ViewsError> {
        let wrapped = format!("<div id=\"fw-page\">{}</div>", body.as_str());
        if is_datastar(headers) {
            let mut patches = Patches::new();
            patches.outer(&Html::raw(wrapped))?;
            return Ok(sse_response(patches.into_string())
                .unwrap_or_else(|_| Response::new(Body::empty())));
        }

        let (client_theme, client_css) = match self.resolve_client_theme(request_ctx) {
            ClientThemeLookup::Ready(ct, css) => (ct, css),
            ClientThemeLookup::None => (ClientTheme::default(), None),
            ClientThemeLookup::Refused(msg) | ClientThemeLookup::SourceFailed(msg) => {
                self.report_client_theme(&msg);
                (ClientTheme::default(), None)
            }
        };

        let (flashes, had_cookie) = self.take_flash(headers, ctx);
        let full_title = format!("{title}{}", self.title_suffix);
        let doc = self.render_document(&DocumentInput {
            headers,
            title: &full_title,
            page_html: &wrapped,
            flashes: &flashes,
            client_theme: &client_theme,
            client_css: client_css.as_deref(),
            ctx,
        });

        let mut builder = Response::builder()
            .status(StatusCode::OK)
            .header(
                CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=utf-8"),
            )
            .header("Content-Security-Policy", &self.csp)
            .header("X-Content-Type-Options", "nosniff")
            .header("Referrer-Policy", "strict-origin-when-cross-origin");
        if had_cookie {
            builder = builder.header(
                SET_COOKIE,
                format_flash_cookie("", 0, !self.plain_http_cookies),
            );
        }
        Ok(builder
            .body(Body::from(doc.into_string()))
            .unwrap_or_else(|_| Response::new(Body::empty())))
    }

    /// Renders a page response for a [`seroni_http::Request`], forwarding its headers and optional
    /// authenticated [`Context`].
    ///
    /// # Errors
    ///
    /// Returns [`ViewsError`] on SSE formatting errors.
    pub fn page_for_request(
        &self,
        req: &Request,
        title: &str,
        body: &Html,
        ctx: &RenderCtx,
    ) -> Result<Response<Body>, ViewsError> {
        self.page_with_context(&req.headers, req.context(), title, body, ctx)
    }

    /// Serves the per-client override stylesheet (`GET`/`HEAD <prefix>client/theme.css`) resolved
    /// solely from `request_ctx` (contract section 18 rule 10):
    /// - `405 Method Not Allowed` with `Allow: GET, HEAD` for other methods.
    /// - `503 Service Unavailable` with `Cache-Control: no-store` when the source fails.
    /// - `404 Not Found` with `Cache-Control: private, no-cache` when no source is configured,
    ///   `request_ctx` is `None`, the override is refused, or the client has no token overrides.
    /// - `304 Not Modified` when `If-None-Match` matches the stylesheet's `ETag`.
    /// - `200 OK` with `Content-Type: text/css; charset=utf-8`, `ETag`,
    ///   `X-Content-Type-Options: nosniff`, and `Cache-Control: private, max-age=31536000,
    ///   immutable` when `?v=` matches the current version (otherwise `private, no-cache`).
    #[must_use]
    pub fn serve_client_theme(
        &self,
        method: &Method,
        query: Option<&str>,
        headers: &HeaderMap,
        request_ctx: Option<&Context>,
    ) -> Response<Body> {
        if *method != Method::GET && *method != Method::HEAD {
            return Response::builder()
                .status(StatusCode::METHOD_NOT_ALLOWED)
                .header(ALLOW, "GET, HEAD")
                .body(Body::from("method not allowed"))
                .unwrap_or_else(|_| Response::new(Body::empty()));
        }

        let css = match self.resolve_client_theme(request_ctx) {
            ClientThemeLookup::Ready(_, Some(css)) => css,
            ClientThemeLookup::Ready(_, None) | ClientThemeLookup::None => {
                return client_theme_not_found();
            }
            ClientThemeLookup::Refused(msg) => {
                self.report_client_theme(&msg);
                return client_theme_not_found();
            }
            ClientThemeLookup::SourceFailed(msg) => {
                self.report_client_theme(&msg);
                return Response::builder()
                    .status(StatusCode::SERVICE_UNAVAILABLE)
                    .header(CACHE_CONTROL, "no-store")
                    .body(Body::from("the theme is unavailable"))
                    .unwrap_or_else(|_| Response::new(Body::empty()));
            }
        };

        let (version, etag) = css_version(&css);
        let version_matches = query.is_some_and(|q| {
            form_urlencoded::parse(q.as_bytes()).any(|(k, v)| k == "v" && v == version)
        });
        let cache_control = if version_matches {
            "private, max-age=31536000, immutable"
        } else {
            "private, no-cache"
        };

        if let Some(inm) = headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok())
            && matches_etag(inm, &etag)
        {
            return Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header(CACHE_CONTROL, cache_control)
                .header(ETAG, &etag)
                .header("X-Content-Type-Options", "nosniff")
                .body(Body::empty())
                .unwrap_or_else(|_| Response::new(Body::empty()));
        }

        let body = if *method == Method::HEAD {
            Body::empty()
        } else {
            Body::from(css.clone())
        };
        Response::builder()
            .status(StatusCode::OK)
            .header(
                CONTENT_TYPE,
                HeaderValue::from_static("text/css; charset=utf-8"),
            )
            .header(CACHE_CONTROL, cache_control)
            .header(ETAG, &etag)
            .header("X-Content-Type-Options", "nosniff")
            .header(CONTENT_LENGTH, css.len().to_string())
            .body(body)
            .unwrap_or_else(|_| Response::new(Body::empty()))
    }

    fn resolve_client_theme(&self, request_ctx: Option<&Context>) -> ClientThemeLookup {
        let (Some(source), Some(cx)) = (&self.client_theme, request_ctx) else {
            return ClientThemeLookup::None;
        };
        let ct = match source(cx) {
            Ok(ct) => ct,
            Err(err) => {
                return ClientThemeLookup::SourceFailed(format!(
                    "views: the client theme's source failed: {err}"
                ));
            }
        };
        if let Some(problem) = ct.problem() {
            return ClientThemeLookup::Refused(format!(
                "views: the client theme is refused: {problem}"
            ));
        }
        if ct.tokens.is_empty() {
            return ClientThemeLookup::Ready(ct, None);
        }
        match ct.to_css() {
            Ok(css) => ClientThemeLookup::Ready(ct, Some(css)),
            Err(err) => {
                ClientThemeLookup::Refused(format!("views: the client theme is refused: {err}"))
            }
        }
    }

    fn report_client_theme(&self, msg: &str) {
        if let Some(reporter) = &self.client_theme_reporter {
            reporter(msg);
        }
    }

    /// Answers a successful form POST: 303 See Other to a local `path` (or a Datastar redirect
    /// stream when `Datastar-Request: true`), optionally setting a registered flash key.
    ///
    /// # Errors
    ///
    /// Returns [`ViewsError`] if `path` is not local or `flash_key` is invalid/unregistered.
    pub fn see_other(
        &self,
        headers: &HeaderMap,
        path: &str,
        flash_key: Option<&str>,
        is_https: bool,
    ) -> Result<Response<Body>, ViewsError> {
        if !is_local_path(path) {
            return Err(ViewsError::Datastar(DatastarError::UnsafeRedirect));
        }
        let cookie = match flash_key {
            Some(k) if !k.is_empty() => Some(self.flash_cookie_header(k, is_https)?),
            _ => None,
        };
        if is_datastar(headers) {
            let mut patches = Patches::new();
            patches.redirect(path)?;
            let mut resp = sse_response(patches.into_string())
                .unwrap_or_else(|_| Response::new(Body::empty()));
            if let Some(c) = cookie
                && let Ok(val) = HeaderValue::from_str(&c)
            {
                resp.headers_mut().append(SET_COOKIE, val);
            }
            return Ok(resp);
        }
        let mut builder = Response::builder()
            .status(StatusCode::SEE_OTHER)
            .header(LOCATION, path);
        if let Some(c) = cookie {
            builder = builder.header(SET_COOKIE, c);
        }
        Ok(builder
            .body(Body::empty())
            .unwrap_or_else(|_| Response::new(Body::empty())))
    }

    /// Renders a Datastar SSE response from a closure populating [`Patches`].
    ///
    /// # Errors
    ///
    /// Returns [`ViewsError`] if any patch fails.
    pub fn stream(
        &self,
        build: impl FnOnce(&mut Patches) -> Result<(), DatastarError>,
    ) -> Result<Response<Body>, ViewsError> {
        let mut patches = Patches::new();
        build(&mut patches)?;
        Ok(sse_response(patches.into_string()).unwrap_or_else(|_| Response::new(Body::empty())))
    }

    fn take_flash(&self, headers: &HeaderMap, ctx: &RenderCtx) -> (Vec<Flash>, bool) {
        let Some(raw) = headers.get(COOKIE).and_then(|v| v.to_str().ok()) else {
            return (Vec::new(), false);
        };
        for pair in raw.split(';') {
            if let Some((k, v)) = pair.trim().split_once('=')
                && k.trim() == FLASH_COOKIE
            {
                let key = v.trim();
                if is_valid_flash_key(key)
                    && let Some(flash) = self.flashes.get(key)
                {
                    let mut localized = flash.clone();
                    let sum_key = format!("flash.{key}");
                    if ctx.has(&sum_key) {
                        localized.summary = ctx.t(&sum_key);
                    }
                    let det_key = format!("flash.{key}.detail");
                    if ctx.has(&det_key) {
                        localized.detail = ctx.t(&det_key);
                    }
                    return (vec![localized], true);
                }
                return (Vec::new(), true);
            }
        }
        (Vec::new(), false)
    }

    fn render_document(&self, input: &DocumentInput<'_>) -> Html {
        let mut b = HtmlBuf::with_capacity(input.page_html.len() + 512);
        b.raw("<!doctype html><html");
        b.attr("lang", input.ctx.locale());
        if self.shell.is_some() {
            let (choice, dark) = theme_from_headers(input.headers);
            let collapsed = sidebar_collapsed_from_headers(input.headers);
            let attrs = html_attrs(&[theme_html_attrs(choice, dark), shell_html_attrs(collapsed)]);
            b.spread_attrs(&attrs);
        }
        b.raw("><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>");
        b.text(input.title);
        b.raw("</title>");
        for sheet in &self.stylesheets {
            if let Some(url) = self.assets.url(sheet) {
                b.raw("<link rel=\"stylesheet\"");
                b.attr("href", &url);
                b.raw(">");
            }
        }
        if let Some(css) = input.client_css {
            let (version, _) = css_version(css);
            let href = format!("{}?v={version}", self.client_theme_path());
            b.raw("<link rel=\"stylesheet\"");
            b.attr("href", &href);
            b.raw(">");
        }
        if let Some(ds_url) = self.assets.url("datastar.js") {
            b.raw("<script type=\"module\"");
            b.attr("src", &ds_url);
            b.raw("></script>");
        }
        for script in &self.document_scripts {
            if script == "datastar.js" {
                continue;
            }
            if let Some(url) = self.assets.url(script) {
                b.raw("<script type=\"module\"");
                b.attr("src", &url);
                b.raw("></script>");
            }
        }
        b.raw("</head><body class=\"min-h-screen bg-background text-foreground antialiased\">");
        if let Some(shell_builder) = &self.shell {
            let mut props = shell_builder(input.headers);
            if props.theme.is_empty() {
                let (choice, _) = theme_from_headers(input.headers);
                props.theme = choice.as_str().to_owned();
            }
            input.client_theme.apply_brand(&mut props);
            if props.nav_open.is_empty() {
                props.nav_open = nav_open_from_headers(input.headers);
            }
            if props.nav_scroll == 0 {
                props.nav_scroll = nav_scroll_from_headers(input.headers);
            }
            let mut inner = HtmlBuf::with_capacity(input.page_html.len() + 128);
            inner.raw("<div id=\"fw-flash-stack\" class=\"fixed top-4 right-4 z-50 flex flex-col gap-2\" aria-live=\"polite\">");
            for f in input.flashes {
                inner.push(&render_flash_item(f));
            }
            inner.raw("</div>");
            inner.raw(input.page_html);
            let inner_html = inner.finish();
            b.push(&app_shell(input.ctx, &props, &inner_html));
        } else {
            b.raw("<div id=\"fw-flash-stack\" class=\"fixed top-4 right-4 z-50 flex flex-col gap-2\" aria-live=\"polite\">");
            for f in input.flashes {
                b.push(&render_flash_item(f));
            }
            b.raw("</div>");
            b.raw("<main>");
            b.raw(input.page_html);
            b.raw("</main>");
        }
        b.raw("</body></html>");
        b.finish()
    }
}

struct DocumentInput<'a> {
    headers: &'a HeaderMap,
    title: &'a str,
    page_html: &'a str,
    flashes: &'a [Flash],
    client_theme: &'a ClientTheme,
    client_css: Option<&'a str>,
    ctx: &'a RenderCtx,
}

enum ClientThemeLookup {
    None,
    Ready(ClientTheme, Option<String>),
    Refused(String),
    SourceFailed(String),
}

fn client_theme_not_found() -> Response<Body> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(CACHE_CONTROL, "private, no-cache")
        .body(Body::empty())
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

fn format_flash_cookie(value: &str, max_age: i64, secure: bool) -> String {
    let base = format!("{FLASH_COOKIE}={value}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax");
    if secure {
        format!("{base}; Secure")
    } else {
        base
    }
}

fn render_flash_item(flash: &Flash) -> Html {
    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("role", "status")
        .attr("data-flash-kind", flash.kind.as_str())
        .attr(
            "class",
            "rounded-md border px-4 py-3 text-sm shadow-sm bg-card text-card-foreground",
        )
        .gt();
    b.raw("<p class=\"font-medium\">");
    b.text(&flash.summary);
    b.raw("</p>");
    if !flash.detail.is_empty() {
        b.raw("<p class=\"mt-1 text-xs text-muted-foreground\">");
        b.raw(&escape_html(&flash.detail));
        b.raw("</p>");
    }
    b.close("div");
    b.finish()
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::future::Future;
    use std::pin::pin;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::task::{Context as TaskContext, Poll, Waker};

    use http::{HeaderMap, HeaderValue, Method, Response, StatusCode};
    use http_body_util::BodyExt as _;
    use regex::Regex;
    use seroni_core::{ClientId, Context};

    use super::*;
    use crate::kit::appshell::{AppShellProps, Brand};
    use crate::theme::{ClientTheme, ThemeValues};

    const APP_THEME: &str =
        ":root { --primary: #4f46e5; --radius-md: 6px; }\n.dark { --primary: #818cf8; }\n";

    #[test]
    fn only_a_script_that_writes_a_style_allows_inline_styles() {
        let policy = |script: &str| {
            let config = ViewsConfig::default().with_document_scripts([script.to_owned()]);
            let views = Views::new(Arc::new(Assets::load()), config).unwrap();
            views.csp_header().to_owned()
        };
        let plain = csp(&[]).unwrap();
        let styled = plain.replace("; style-src 'self';", "; style-src 'self' 'unsafe-inline';");
        assert_ne!(styled, plain);
        assert_eq!(policy("fc-push.js"), plain);
        assert_eq!(policy("fc-code-editor.js"), styled);
        assert_eq!(policy("fc-diagram.js"), styled);
    }

    fn poll_immediate<F: Future>(fut: F) -> F::Output {
        let mut cx = TaskContext::from_waker(Waker::noop());
        let mut fut = pin!(fut);
        match fut.as_mut().poll(&mut cx) {
            Poll::Ready(v) => v,
            Poll::Pending => panic!("expected immediate future"),
        }
    }

    fn body_text(resp: Response<Body>) -> String {
        let bytes = poll_immediate(resp.into_body().collect())
            .unwrap()
            .to_bytes();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    fn stylesheets(html: &str) -> Vec<String> {
        let re = Regex::new(r#"<link rel="stylesheet" href="([^"]+)""#).unwrap();
        re.captures_iter(html)
            .map(|c| c[1].replace("&amp;", "&"))
            .collect()
    }

    fn client_ctx(id: &str) -> Context {
        Context::new(ClientId::new(id).unwrap())
    }

    fn blue_theme() -> ClientTheme {
        let mut tokens = ThemeValues::default();
        tokens
            .root
            .insert("--primary".to_owned(), "#1d4ed8".to_owned());
        tokens
            .root
            .insert("--radius-md".to_owned(), "6px".to_owned());
        tokens
            .dark
            .insert("--primary".to_owned(), "#60a5fa".to_owned());
        ClientTheme {
            tokens,
            brand: Brand::default(),
        }
    }

    #[test]
    fn application_theme_linked_after_kit_and_served_as_asset() {
        let assets = Arc::new(
            Assets::load()
                .with_theme("app-theme.css", APP_THEME.as_bytes().to_vec())
                .unwrap(),
        );
        let views = Views::new(
            Arc::clone(&assets),
            ViewsConfig::default().with_theme("app-theme.css"),
        )
        .unwrap();

        let headers = HeaderMap::new();
        let ctx = views.render_ctx(&headers, None, None);
        let resp = views
            .page(&headers, "Orders", &Html::raw("<p>orders</p>"), &ctx)
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let html = body_text(resp);
        assert!(!html.contains("<style"));
        assert_eq!(
            stylesheets(&html),
            vec![
                assets.url("kit.css").unwrap(),
                assets.url("app-theme.css").unwrap(),
            ]
        );

        let url = assets.url("app-theme.css").unwrap();
        let (path, query) = url.split_once('?').unwrap();
        let served = assets.serve(&Method::GET, path, Some(query), &HeaderMap::new());
        assert_eq!(served.status(), StatusCode::OK);
        assert_eq!(
            served.headers().get(CACHE_CONTROL).unwrap(),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(
            served.headers().get(CONTENT_TYPE).unwrap(),
            "text/css; charset=utf-8"
        );
        assert_eq!(body_text(served), APP_THEME);
    }

    #[test]
    fn application_theme_precedes_extra_stylesheets() {
        let assets = Arc::new(
            Assets::load()
                .with_file("app-theme.css", APP_THEME.as_bytes().to_vec())
                .with_file("extra.css", b"p{}".to_vec()),
        );
        let views = Views::new(
            Arc::clone(&assets),
            ViewsConfig::default()
                .with_stylesheets(["extra.css"])
                .with_theme("app-theme.css"),
        )
        .unwrap();

        let headers = HeaderMap::new();
        let ctx = views.render_ctx(&headers, None, None);
        let html = body_text(
            views
                .page(&headers, "Orders", &Html::raw("<p>x</p>"), &ctx)
                .unwrap(),
        );
        assert_eq!(
            stylesheets(&html),
            vec![
                assets.url("kit.css").unwrap(),
                assets.url("app-theme.css").unwrap(),
                assets.url("extra.css").unwrap(),
            ]
        );
    }

    #[test]
    fn invalid_theme_or_non_css_fails_build() {
        let assets = Arc::new(
            Assets::load()
                .with_file("bad.css", b":root { --primary: #000; }".to_vec())
                .with_file("x.js", b"1".to_vec()),
        );
        for name in ["bad.css", "x.js", "missing.css"] {
            assert!(
                Views::new(Arc::clone(&assets), ViewsConfig::default().with_theme(name)).is_err(),
                "Views::new should reject {name}"
            );
        }
        let err = Views::new(assets, ViewsConfig::default().with_theme("bad.css"))
            .err()
            .unwrap()
            .to_string();
        assert!(err.contains("bad.css"), "got {err}");
        assert!(err.contains("--primary"), "got {err}");

        assert!(
            Assets::load()
                .with_theme("bad.css", b"body { color: red; }".to_vec())
                .is_err()
        );
        assert!(
            Assets::load()
                .with_theme("not-css.js", b"".to_vec())
                .is_err()
        );
    }

    #[test]
    fn client_override_reaches_only_that_client_and_never_puts_id_in_url() {
        let mut map = BTreeMap::new();
        map.insert("c1".to_owned(), blue_theme());
        let mut c2_tokens = ThemeValues::default();
        c2_tokens
            .root
            .insert("--radius-md".to_owned(), "0".to_owned());
        map.insert(
            "c2".to_owned(),
            ClientTheme {
                tokens: c2_tokens,
                brand: Brand::default(),
            },
        );

        let reported = Arc::new(Mutex::new(Vec::<String>::new()));
        let reported_cb = Arc::clone(&reported);
        let assets = Arc::new(
            Assets::load()
                .with_theme("app-theme.css", APP_THEME.as_bytes().to_vec())
                .unwrap(),
        );
        let views = Views::new(
            Arc::clone(&assets),
            ViewsConfig::default()
                .with_theme("app-theme.css")
                .with_client_theme(move |cx| {
                    Ok(map.get(cx.client().as_str()).cloned().unwrap_or_default())
                })
                .with_client_theme_reporter(move |msg| {
                    reported_cb.lock().unwrap().push(msg.to_owned());
                }),
        )
        .unwrap();

        let headers = HeaderMap::new();
        let rctx = views.render_ctx(&headers, None, None);
        let c1 = client_ctx("c1");
        let c2 = client_ctx("c2");
        let c3 = client_ctx("c3");

        let html1 = body_text(
            views
                .page_with_context(
                    &headers,
                    Some(&c1),
                    "Orders",
                    &Html::raw("<p>hi</p>"),
                    &rctx,
                )
                .unwrap(),
        );
        assert!(!html1.contains("<style"));
        let links1 = stylesheets(&html1);
        assert_eq!(links1.len(), 3);
        assert_eq!(links1[0], assets.url("kit.css").unwrap());
        assert_eq!(links1[1], assets.url("app-theme.css").unwrap());
        assert!(links1[2].starts_with("/fw-ui/client/theme.css?v="));
        assert!(!links1[2].contains("c1"));

        let (_, query1) = links1[2].split_once('?').unwrap();
        let css1 = views.serve_client_theme(&Method::GET, Some(query1), &headers, Some(&c1));
        assert_eq!(css1.status(), StatusCode::OK);
        assert_eq!(
            css1.headers().get(CONTENT_TYPE).unwrap(),
            "text/css; charset=utf-8"
        );
        assert_eq!(
            css1.headers().get(CACHE_CONTROL).unwrap(),
            "private, max-age=31536000, immutable"
        );
        let etag1 = css1.headers().get(ETAG).unwrap().clone();
        assert_eq!(body_text(css1), blue_theme().to_css().unwrap());

        // If-None-Match returns 304 with empty body.
        let mut inm = HeaderMap::new();
        inm.insert(IF_NONE_MATCH, etag1);
        let not_mod = views.serve_client_theme(&Method::GET, Some(query1), &inm, Some(&c1));
        assert_eq!(not_mod.status(), StatusCode::NOT_MODIFIED);
        assert!(body_text(not_mod).is_empty());

        // Outdated version gets private, no-cache.
        let old =
            views.serve_client_theme(&Method::GET, Some("v=000000000000"), &headers, Some(&c1));
        assert_eq!(old.status(), StatusCode::OK);
        assert_eq!(
            old.headers().get(CACHE_CONTROL).unwrap(),
            "private, no-cache"
        );

        // Another client requesting c1's URL gets its own values, never c1's, with private, no-cache.
        let other = views.serve_client_theme(&Method::GET, Some(query1), &headers, Some(&c2));
        assert_eq!(other.status(), StatusCode::OK);
        assert_eq!(
            other.headers().get(CACHE_CONTROL).unwrap(),
            "private, no-cache"
        );
        let other_body = body_text(other);
        assert!(!other_body.contains("#1d4ed8"));
        assert_eq!(other_body, ":root{--radius-md:0}\n");

        // Client without override has no link and 404 stylesheet.
        let html3 = body_text(
            views
                .page_with_context(
                    &headers,
                    Some(&c3),
                    "Orders",
                    &Html::raw("<p>hi</p>"),
                    &rctx,
                )
                .unwrap(),
        );
        assert_eq!(stylesheets(&html3).len(), 2);
        let missing = views.serve_client_theme(&Method::GET, Some(query1), &headers, Some(&c3));
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        assert!(reported.lock().unwrap().is_empty());
    }

    #[test]
    fn refused_override_is_dropped_whole_and_reported_without_values() {
        let mut bad_tokens = ThemeValues::default();
        bad_tokens
            .root
            .insert("--primary".to_owned(), "#fff;}body{display:none".to_owned());
        bad_tokens
            .root
            .insert("--radius-md".to_owned(), "6px".to_owned());
        let bad = ClientTheme {
            tokens: bad_tokens,
            brand: Brand {
                name: "Bad".to_owned(),
                logo_url: "/logo.png".to_owned(),
                logo_svg: String::new(),
                logo_height: 0,
            },
        };

        let reported = Arc::new(Mutex::new(Vec::<String>::new()));
        let reported_cb = Arc::clone(&reported);
        let assets = Arc::new(Assets::load());
        let views = Views::new(
            assets,
            ViewsConfig::default()
                .with_shell(|_| AppShellProps::default())
                .with_client_theme(move |_| Ok(bad.clone()))
                .with_client_theme_reporter(move |msg| {
                    reported_cb.lock().unwrap().push(msg.to_owned());
                }),
        )
        .unwrap();

        let headers = HeaderMap::new();
        let rctx = views.render_ctx(&headers, None, None);
        let c1 = client_ctx("c1");
        let page = views
            .page_with_context(
                &headers,
                Some(&c1),
                "Orders",
                &Html::raw("<p>hi</p>"),
                &rctx,
            )
            .unwrap();
        assert_eq!(page.status(), StatusCode::OK);
        let html = body_text(page);
        assert_eq!(stylesheets(&html).len(), 1);
        assert!(!html.contains("/logo.png"));

        let msgs = reported.lock().unwrap();
        assert_eq!(msgs.len(), 1);
        assert!(!msgs[0].contains("display:none"));
        drop(msgs);

        let css = views.serve_client_theme(&Method::GET, None, &headers, Some(&c1));
        assert_eq!(css.status(), StatusCode::NOT_FOUND);
        assert!(!body_text(css).contains("display"));
    }

    #[test]
    fn failing_source_leaves_page_ok_and_stylesheet_503_no_store() {
        let reported = Arc::new(AtomicUsize::new(0));
        let reported_cb = Arc::clone(&reported);
        let assets = Arc::new(Assets::load());
        let views = Views::new(
            assets,
            ViewsConfig::default()
                .with_client_theme(|_| Err("database down".to_owned()))
                .with_client_theme_reporter(move |_| {
                    reported_cb.fetch_add(1, Ordering::Relaxed);
                }),
        )
        .unwrap();

        let headers = HeaderMap::new();
        let rctx = views.render_ctx(&headers, None, None);
        let c1 = client_ctx("c1");
        let page = views
            .page_with_context(
                &headers,
                Some(&c1),
                "Orders",
                &Html::raw("<p>hi</p>"),
                &rctx,
            )
            .unwrap();
        assert_eq!(page.status(), StatusCode::OK);
        assert_eq!(stylesheets(&body_text(page)).len(), 1);
        assert_eq!(reported.load(Ordering::Relaxed), 1);

        let css = views.serve_client_theme(&Method::GET, None, &headers, Some(&c1));
        assert_eq!(css.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(css.headers().get(CACHE_CONTROL).unwrap(), "no-store");
    }

    #[test]
    fn unused_theme_options_produce_byte_identical_output() {
        let assets = Arc::new(Assets::load());
        let plain_views = Views::new(Arc::clone(&assets), ViewsConfig::default()).unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_cb = Arc::clone(&calls);
        let with_client_views = Views::new(
            Arc::clone(&assets),
            ViewsConfig::default().with_client_theme(move |_| {
                calls_cb.fetch_add(1, Ordering::Relaxed);
                Ok(ClientTheme::default())
            }),
        )
        .unwrap();

        let headers = HeaderMap::new();
        let rctx = plain_views.render_ctx(&headers, None, None);
        let body = Html::raw("<p>orders</p>");
        let plain = body_text(plain_views.page(&headers, "Orders", &body, &rctx).unwrap());

        // Without context, source is not called and output is byte-identical.
        let no_ctx = body_text(
            with_client_views
                .page(&headers, "Orders", &body, &rctx)
                .unwrap(),
        );
        assert_eq!(no_ctx, plain);
        assert_eq!(calls.load(Ordering::Relaxed), 0);

        // With context returning empty ClientTheme, source is called once and output is byte-identical.
        let c1 = client_ctx("c1");
        let empty_override = body_text(
            with_client_views
                .page_with_context(&headers, Some(&c1), "Orders", &body, &rctx)
                .unwrap(),
        );
        assert_eq!(empty_override, plain);
        assert_eq!(calls.load(Ordering::Relaxed), 1);

        // Without client theme configured, serve_client_theme answers 404.
        let resp = plain_views.serve_client_theme(&Method::GET, None, &headers, Some(&c1));
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn client_brand_fills_shell_unless_shell_has_one() {
        let branded = ClientTheme {
            tokens: ThemeValues::default(),
            brand: Brand {
                name: "Client One".to_owned(),
                logo_url: "/brand/c1.png".to_owned(),
                logo_svg: String::new(),
                logo_height: 28,
            },
        };
        let assets = Arc::new(Assets::load());
        let b1 = branded.clone();
        let views = Views::new(
            Arc::clone(&assets),
            ViewsConfig::default()
                .with_shell(|_| AppShellProps::default())
                .with_client_theme(move |_| Ok(b1.clone())),
        )
        .unwrap();

        let headers = HeaderMap::new();
        let rctx = views.render_ctx(&headers, None, None);
        let c1 = client_ctx("c1");
        let html = body_text(
            views
                .page_with_context(
                    &headers,
                    Some(&c1),
                    "Orders",
                    &Html::raw("<p>hi</p>"),
                    &rctx,
                )
                .unwrap(),
        );
        assert!(html.contains(r#"src="/brand/c1.png""#));
        assert!(html.contains(r#"alt="Client One""#));
        // Brand without tokens links no client stylesheet.
        assert_eq!(stylesheets(&html).len(), 1);

        // When the shell has its own brand, the shell's brand wins.
        let views_own = Views::new(
            assets,
            ViewsConfig::default()
                .with_shell(|_| AppShellProps {
                    brand: Brand {
                        name: "Application".to_owned(),
                        logo_url: "/app.png".to_owned(),
                        logo_svg: String::new(),
                        logo_height: 0,
                    },
                    ..AppShellProps::default()
                })
                .with_client_theme(move |_| Ok(branded.clone())),
        )
        .unwrap();
        let html_own = body_text(
            views_own
                .page_with_context(
                    &headers,
                    Some(&c1),
                    "Orders",
                    &Html::raw("<p>hi</p>"),
                    &rctx,
                )
                .unwrap(),
        );
        assert!(!html_own.contains("/brand/c1.png"));
        assert!(html_own.contains(r#"src="/app.png""#));
    }

    #[test]
    fn client_theme_method_not_allowed_and_head() {
        let assets = Arc::new(Assets::load());
        let views = Views::new(
            assets,
            ViewsConfig::default().with_client_theme(|_| Ok(blue_theme())),
        )
        .unwrap();
        let c1 = client_ctx("c1");
        let headers = HeaderMap::new();

        let post = views.serve_client_theme(&Method::POST, None, &headers, Some(&c1));
        assert_eq!(post.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(post.headers().get(ALLOW).unwrap(), "GET, HEAD");

        let head = views.serve_client_theme(&Method::HEAD, None, &headers, Some(&c1));
        assert_eq!(head.status(), StatusCode::OK);
        assert!(head.headers().get(CONTENT_LENGTH).is_some());
        let etag = head
            .headers()
            .get(ETAG)
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        assert!(body_text(head).is_empty());

        let mut weak_inm = HeaderMap::new();
        weak_inm.insert(
            IF_NONE_MATCH,
            HeaderValue::from_str(&format!("W/{etag}")).unwrap(),
        );
        let weak_304 = views.serve_client_theme(&Method::GET, None, &weak_inm, Some(&c1));
        assert_eq!(weak_304.status(), StatusCode::NOT_MODIFIED);
    }
}
