//! Datastar 1.0 SSE adapter (`docs/contracts/http.md` section 10,
//! `docs/contracts/server-rendered-ui.md` section 15).

use std::time::Duration;

use axum::body::Body;
use http::header::{CACHE_CONTROL, CONNECTION, CONTENT_TYPE};
use http::{HeaderMap, HeaderValue, Method, Response, StatusCode, Uri};
use serde::de::DeserializeOwned;
use thiserror::Error;
use url::form_urlencoded;

/// Request header sent by every Datastar backend action (`@get`, `@post`, ...).
pub const REQUEST_HEADER: &str = "Datastar-Request";

/// Maximum request body size read by [`read_signals`] (`1 MiB`).
pub const MAX_SIGNAL_BYTES: usize = 1 << 20;

/// Default SSE reconnect delay; `retry:` is emitted only for non-default values.
pub const DEFAULT_RETRY: Duration = Duration::from_millis(1000);

/// Errors returned by Datastar SSE formatting or signal reading.
#[derive(Debug, Error)]
pub enum DatastarError {
    /// Invalid patch options (blank elements, multiline selector/id, etc.).
    #[error("ds: {0}")]
    InvalidPatch(String),
    /// Unsafe (non-local) redirect path.
    #[error("ds: redirect path must be a local path starting with '/' (not '//')")]
    UnsafeRedirect,
    /// Signals payload exceeded [`MAX_SIGNAL_BYTES`].
    #[error("ds: signals payload exceeds {MAX_SIGNAL_BYTES} bytes")]
    PayloadTooLarge,
    /// Signals JSON was missing or malformed.
    #[error("ds: invalid signals JSON: {0}")]
    InvalidSignals(String),
}

/// Reports whether HTTP request headers indicate a Datastar backend action.
#[must_use]
pub fn is_datastar(headers: &HeaderMap) -> bool {
    headers
        .get(REQUEST_HEADER)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("true"))
}

/// Reports whether `path` is a safe local path (starts with `/`, not `//`, no `\`, no control chars).
#[must_use]
pub fn is_local_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && !path.contains('\\')
        && !path.bytes().any(|b| b < 0x20 || b == 0x7f)
}

/// Datastar 1.0 element patch mode.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum PatchMode {
    /// Morph matching element by id or selector (default; omitted on the wire).
    #[default]
    Outer,
    /// Replace children of target element.
    Inner,
    /// Replace target element without morphing.
    Replace,
    /// Prepend inside target element.
    Prepend,
    /// Append inside target element.
    Append,
    /// Insert before target element.
    Before,
    /// Insert after target element.
    After,
    /// Remove target element(s).
    Remove,
}

impl PatchMode {
    /// Wire representation of this mode.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Outer => "outer",
            Self::Inner => "inner",
            Self::Replace => "replace",
            Self::Prepend => "prepend",
            Self::Append => "append",
            Self::Before => "before",
            Self::After => "after",
            Self::Remove => "remove",
        }
    }
}

/// XML namespace for patched markup.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum PatchNamespace {
    /// HTML namespace (default; omitted on the wire).
    #[default]
    Html,
    /// SVG namespace.
    Svg,
    /// MathML namespace.
    MathMl,
}

impl PatchNamespace {
    /// Wire representation of this namespace.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Html => "html",
            Self::Svg => "svg",
            Self::MathMl => "mathml",
        }
    }
}

/// Options for one `datastar-patch-elements` SSE event.
#[derive(Debug, Clone, Default)]
pub struct PatchOptions {
    /// Optional SSE `id:` field.
    pub event_id: Option<String>,
    /// Optional SSE `retry:` field (emitted only when different from [`DEFAULT_RETRY`]).
    pub retry: Option<Duration>,
    /// Optional CSS selector targeting elements to patch.
    pub selector: Option<String>,
    /// Patch mode (defaults to [`PatchMode::Outer`]).
    pub mode: PatchMode,
    /// Whether to request a browser view transition.
    pub view_transition: bool,
    /// Markup namespace (defaults to [`PatchNamespace::Html`]).
    pub namespace: PatchNamespace,
}

impl PatchOptions {
    /// Targets `selector` with [`PatchMode::Inner`].
    #[must_use]
    pub fn inner(selector: impl Into<String>) -> Self {
        Self {
            selector: Some(selector.into()),
            mode: PatchMode::Inner,
            ..Self::default()
        }
    }

    /// Targets `selector` with [`PatchMode::Append`].
    #[must_use]
    pub fn append(selector: impl Into<String>) -> Self {
        Self {
            selector: Some(selector.into()),
            mode: PatchMode::Append,
            ..Self::default()
        }
    }

    /// Targets `selector` with [`PatchMode::Prepend`].
    #[must_use]
    pub fn prepend(selector: impl Into<String>) -> Self {
        Self {
            selector: Some(selector.into()),
            mode: PatchMode::Prepend,
            ..Self::default()
        }
    }

    /// Targets `selector` with [`PatchMode::Replace`].
    #[must_use]
    pub fn replace(selector: impl Into<String>) -> Self {
        Self {
            selector: Some(selector.into()),
            mode: PatchMode::Replace,
            ..Self::default()
        }
    }

    /// Targets `selector` with [`PatchMode::Remove`].
    #[must_use]
    pub fn remove(selector: impl Into<String>) -> Self {
        Self {
            selector: Some(selector.into()),
            mode: PatchMode::Remove,
            ..Self::default()
        }
    }
}

/// Options for one `datastar-patch-signals` SSE event.
#[derive(Debug, Clone, Default)]
pub struct SignalsOptions {
    /// Optional SSE `id:` field.
    pub event_id: Option<String>,
    /// Optional SSE `retry:` field.
    pub retry: Option<Duration>,
    /// When `true`, emits `data: onlyIfMissing true`.
    pub only_if_missing: bool,
}

/// Formats a `datastar-patch-elements` SSE frame.
///
/// # Errors
///
/// Returns [`DatastarError::InvalidPatch`] if elements are blank (except for [`PatchMode::Remove`]
/// with a selector) or if `selector`/`event_id` contains line breaks.
pub fn format_patch_elements(elements: &str, opts: &PatchOptions) -> Result<String, DatastarError> {
    let remove = opts.mode == PatchMode::Remove;
    let blank = elements.trim().is_empty();
    if let Some(sel) = &opts.selector
        && sel.trim().is_empty()
    {
        return Err(DatastarError::InvalidPatch(
            "selector must not be blank".to_owned(),
        ));
    }
    if remove && opts.selector.is_none() && blank {
        return Err(DatastarError::InvalidPatch(
            "removing needs a selector or the elements to remove".to_owned(),
        ));
    }
    if !remove && blank {
        return Err(DatastarError::InvalidPatch(
            "elements must not be blank".to_owned(),
        ));
    }

    let mut out = String::new();
    begin_event(
        &mut out,
        "datastar-patch-elements",
        opts.event_id.as_deref(),
        opts.retry,
    )?;
    if let Some(sel) = &opts.selector {
        check_single_line("selector", sel)?;
        out.push_str("data: selector ");
        out.push_str(sel);
        out.push('\n');
    }
    if opts.mode != PatchMode::Outer {
        out.push_str("data: mode ");
        out.push_str(opts.mode.as_str());
        out.push('\n');
    }
    if opts.view_transition {
        out.push_str("data: useViewTransition true\n");
    }
    if opts.namespace != PatchNamespace::Html {
        out.push_str("data: namespace ");
        out.push_str(opts.namespace.as_str());
        out.push('\n');
    }
    if !blank {
        write_data_lines(&mut out, "elements", elements);
    }
    out.push('\n');
    Ok(out)
}

/// Formats a `datastar-patch-signals` SSE frame from a JSON value.
///
/// # Errors
///
/// Returns [`DatastarError::InvalidPatch`] if serialization fails or `event_id` contains newlines.
pub fn format_patch_signals(
    signals: &serde_json::Value,
    opts: &SignalsOptions,
) -> Result<String, DatastarError> {
    let json = serde_json::to_string(signals)
        .map_err(|e| DatastarError::InvalidPatch(format!("encode signals: {e}")))?;
    let mut out = String::new();
    begin_event(
        &mut out,
        "datastar-patch-signals",
        opts.event_id.as_deref(),
        opts.retry,
    )?;
    if opts.only_if_missing {
        out.push_str("data: onlyIfMissing true\n");
    }
    write_data_lines(&mut out, "signals", &json);
    out.push('\n');
    Ok(out)
}

/// Formats a Datastar redirect patch (appends a self-removing `<script>` navigating `window.location`
/// to a validated local path).
///
/// # Errors
///
/// Returns [`DatastarError::UnsafeRedirect`] if `path` is not a local path.
pub fn format_redirect(path: &str) -> Result<String, DatastarError> {
    if !is_local_path(path) {
        return Err(DatastarError::UnsafeRedirect);
    }
    let quoted =
        serde_json::to_string(path).map_err(|e| DatastarError::InvalidPatch(e.to_string()))?;
    let script =
        format!("<script data-effect=\"el.remove()\">window.location.assign({quoted})</script>");
    format_patch_elements(&script, &PatchOptions::append("body"))
}

/// Builds a complete HTTP 200 `text/event-stream` response from buffered SSE frames.
///
/// # Errors
///
/// Returns [`http::Error`] only if response construction fails.
pub fn sse_response(body: String) -> Result<Response<Body>, http::Error> {
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"))
        .header(CACHE_CONTROL, HeaderValue::from_static("no-cache"))
        .header(CONNECTION, HeaderValue::from_static("keep-alive"))
        .body(Body::from(body))
}

/// Decodes Datastar signals from either the `datastar` query parameter (`GET`/`HEAD`/`DELETE`)
/// or the JSON request body (other methods), capped at [`MAX_SIGNAL_BYTES`].
///
/// # Errors
///
/// Returns [`DatastarError::PayloadTooLarge`] or [`DatastarError::InvalidSignals`].
pub fn read_signals<T: DeserializeOwned>(
    method: &Method,
    uri: &Uri,
    body: &[u8],
) -> Result<T, DatastarError> {
    if matches!(*method, Method::GET | Method::HEAD | Method::DELETE) {
        let query = uri.query().unwrap_or("");
        for (k, v) in form_urlencoded::parse(query.as_bytes()) {
            if k == "datastar" {
                if v.len() > MAX_SIGNAL_BYTES {
                    return Err(DatastarError::PayloadTooLarge);
                }
                return serde_json::from_str(&v)
                    .map_err(|e| DatastarError::InvalidSignals(e.to_string()));
            }
        }
        return serde_json::from_str("{}")
            .map_err(|e| DatastarError::InvalidSignals(e.to_string()));
    }
    if body.len() > MAX_SIGNAL_BYTES {
        return Err(DatastarError::PayloadTooLarge);
    }
    if body.is_empty() {
        return serde_json::from_str("{}")
            .map_err(|e| DatastarError::InvalidSignals(e.to_string()));
    }
    serde_json::from_slice(body).map_err(|e| DatastarError::InvalidSignals(e.to_string()))
}

fn begin_event(
    out: &mut String,
    event_name: &str,
    event_id: Option<&str>,
    retry: Option<Duration>,
) -> Result<(), DatastarError> {
    out.push_str("event: ");
    out.push_str(event_name);
    out.push('\n');
    if let Some(id) = event_id
        && !id.is_empty()
    {
        check_single_line("event id", id)?;
        out.push_str("id: ");
        out.push_str(id);
        out.push('\n');
    }
    if let Some(r) = retry
        && r != DEFAULT_RETRY
    {
        out.push_str("retry: ");
        out.push_str(&r.as_millis().to_string());
        out.push('\n');
    }
    Ok(())
}

fn check_single_line(field: &str, value: &str) -> Result<(), DatastarError> {
    if value.contains(['\r', '\n']) {
        return Err(DatastarError::InvalidPatch(format!(
            "{field} must not contain a line break"
        )));
    }
    Ok(())
}

fn write_data_lines(out: &mut String, prefix: &str, content: &str) {
    for line in content.replace("\r\n", "\n").split('\n') {
        out.push_str("data: ");
        out.push_str(prefix);
        out.push(' ');
        out.push_str(line);
        out.push('\n');
    }
}
