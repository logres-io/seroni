//! Structured error logging and single-report deduplication (tracing contract section 9,
//! rules 7 and 8).
//!
//! Wherever the framework logs a failure, the line carries the same field keys (`error`,
//! `error_type`, and when offered `error_code`, `error_kind`, `error_origin`, `error_cause`,
//! `error_cause_type`). Error texts are scrubbed of URL credentials, query strings, fragments,
//! bearer/basic tokens, and inline secret assignments, and bounded in length before being emitted.
//!
//! Single-report deduplication ([`Reported`], [`ReportedError`], [`ServiceError::reported`])
//! prevents an error already logged at `ERROR` at an inner boundary from being logged a second
//! time at an outer boundary such as the HTTP error mapper.

use std::any;
use std::collections::BTreeMap;
use std::error::Error;
use std::fmt;
use std::io;
use std::panic::Location;

use crate::config::strip_url;
use crate::context::{
    ApplicationCode, CausationId, Context, ExecutionId, PrincipalId, PrincipalKind,
};
use crate::service_error::ServiceError;

/// Structured log key for the error's whole scrubbed text.
pub const KEY_ERROR: &str = "error";
/// Structured log key for the error type that failed.
pub const KEY_TYPE: &str = "error_type";
/// Structured log key for the machine-readable `UPPER_SNAKE` error code.
pub const KEY_CODE: &str = "error_code";
/// Structured log key for an error kind (such as a use-case kind).
pub const KEY_KIND: &str = "error_kind";
/// Structured log key for where the error was created (`file:line`).
pub const KEY_ORIGIN: &str = "error_origin";
/// Structured log key for the scrubbed text of an underlying cause kept out of `error`.
pub const KEY_CAUSE: &str = "error_cause";
/// Structured log key for the type of that underlying cause.
pub const KEY_CAUSE_TYPE: &str = "error_cause_type";

/// Maximum Unicode scalar values kept in a single scrubbed error or cause string.
pub const MAX_TEXT_LEN: usize = 1024;

/// Maximum `.source()` chain depth walked when extracting error text, causes, or reported flags.
pub const MAX_CAUSE_DEPTH: usize = 20;

/// Where an error was created: source file and 1-based line number (tracing contract section 9
/// rule 7). Carries code location only, never user data.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ErrorOrigin {
    /// Source file path reported by the compiler or caller.
    pub file: &'static str,
    /// 1-based line number in `file`.
    pub line: u32,
}

impl ErrorOrigin {
    /// Captures the caller's source file and line without macros via `#[track_caller]`.
    #[track_caller]
    #[must_use]
    pub const fn here() -> Self {
        let loc = Location::caller();
        Self {
            file: loc.file(),
            line: loc.line(),
        }
    }

    /// Creates an origin from an explicit file name and line number.
    #[must_use]
    pub const fn new(file: &'static str, line: u32) -> Self {
        Self { file, line }
    }

    /// Creates an origin from a standard library [`Location`].
    #[must_use]
    pub const fn from_location(loc: &'static Location<'static>) -> Self {
        Self {
            file: loc.file(),
            line: loc.line(),
        }
    }

    /// Returns the base file name without any leading directory path (stripping both `/` and `\`).
    #[must_use]
    pub fn file_name(&self) -> &'static str {
        let bytes = self.file.as_bytes();
        let mut idx = bytes.len();
        while idx > 0 {
            idx -= 1;
            if bytes[idx] == b'/' || bytes[idx] == b'\\' {
                return &self.file[idx + 1..];
            }
        }
        self.file
    }

    /// Returns `true` when neither file nor line was recorded.
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.file.is_empty() && self.line == 0
    }
}

impl fmt::Display for ErrorOrigin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let name = self.file_name();
        if name.is_empty() {
            return Ok(());
        }
        if self.line > 0 {
            write!(f, "{name}:{}", self.line)
        } else {
            f.write_str(name)
        }
    }
}

/// Captures the caller's [`ErrorOrigin`] (shorthand for [`ErrorOrigin::here`]).
#[track_caller]
#[must_use]
pub const fn origin() -> ErrorOrigin {
    ErrorOrigin::here()
}

/// Structured fields describing a failure on a log line (tracing contract section 9 rule 7).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ErrorFields {
    /// Scrubbed, length-bounded text of the failure (`error`).
    pub error: String,
    /// Error kind such as a use-case error kind (`error_kind`), when applicable.
    pub error_kind: Option<String>,
    /// Machine-readable `UPPER_SNAKE` error code (`error_code`), when applicable.
    pub error_code: Option<String>,
    /// Type name of the error that failed (`error_type`).
    pub error_type: String,
    /// Scrubbed text of the underlying cause kept out of `error` (`error_cause`), when present.
    pub error_cause: Option<String>,
    /// Type name of that underlying cause (`error_cause_type`), when present.
    pub error_cause_type: Option<String>,
    /// Source file and line where the error was constructed (`error_origin`), when recorded.
    pub origin: Option<ErrorOrigin>,
    /// Whether this failure was already logged at `ERROR` (tracing contract section 9 rule 8).
    pub reported: bool,
}

impl ErrorFields {
    /// Creates `ErrorFields` from raw error text and type name, scrubbing and truncating the text.
    #[must_use]
    pub fn new(error: impl AsRef<str>, error_type: impl Into<String>) -> Self {
        Self {
            error: scrub_and_truncate(error.as_ref()),
            error_type: error_type.into(),
            error_kind: None,
            error_code: None,
            error_cause: None,
            error_cause_type: None,
            origin: None,
            reported: false,
        }
    }

    /// Sets `error_code` when non-empty.
    #[must_use]
    pub fn with_code(mut self, code: impl Into<String>) -> Self {
        let code = code.into();
        if !code.is_empty() {
            self.error_code = Some(code);
        }
        self
    }

    /// Sets `error_kind` when non-empty.
    #[must_use]
    pub fn with_kind(mut self, kind: impl Into<String>) -> Self {
        let kind = kind.into();
        if !kind.is_empty() {
            self.error_kind = Some(kind);
        }
        self
    }

    /// Records an underlying cause (walking its `.source()` chain, scrubbing and truncating).
    #[must_use]
    pub fn with_cause(mut self, cause: &(dyn Error + 'static)) -> Self {
        let (text, ty) = extract_cause_summary(cause);
        self.error_cause = Some(text);
        self.error_cause_type = Some(ty);
        self
    }

    /// Records explicit cause text (scrubbed and truncated) and cause type.
    #[must_use]
    pub fn with_cause_text(
        mut self,
        cause: impl AsRef<str>,
        cause_type: impl Into<String>,
    ) -> Self {
        self.error_cause = Some(scrub_and_truncate(cause.as_ref()));
        self.error_cause_type = Some(cause_type.into());
        self
    }

    /// Records the error's source origin.
    #[must_use]
    pub fn with_origin(mut self, origin: ErrorOrigin) -> Self {
        if !origin.is_empty() {
            self.origin = Some(origin);
        }
        self
    }

    /// Sets whether this error was already logged at `ERROR`.
    #[must_use]
    pub fn with_reported(mut self, reported: bool) -> Self {
        self.reported = reported;
        self
    }

    /// Marks these fields as already reported.
    pub fn mark_reported(&mut self) {
        self.reported = true;
    }

    /// Returns `true` if this error was already logged at `ERROR`.
    #[must_use]
    pub fn is_reported(&self) -> bool {
        self.reported
    }

    /// Returns the ordered key-value attributes for structured logging, omitting unset optional
    /// fields and never including details or secrets.
    #[must_use]
    pub fn attrs(&self) -> Vec<(&'static str, String)> {
        let mut out = Vec::with_capacity(7);
        out.push((KEY_ERROR, self.error.clone()));
        out.push((KEY_TYPE, self.error_type.clone()));
        if let Some(code) = self.error_code.as_deref().filter(|s| !s.is_empty()) {
            out.push((KEY_CODE, code.to_owned()));
        }
        if let Some(kind) = self.error_kind.as_deref().filter(|s| !s.is_empty()) {
            out.push((KEY_KIND, kind.to_owned()));
        }
        if let Some(origin) = self.origin.filter(|o| !o.is_empty()) {
            out.push((KEY_ORIGIN, origin.to_string()));
        }
        if let Some(cause) = self.error_cause.as_deref().filter(|s| !s.is_empty()) {
            out.push((KEY_CAUSE, cause.to_owned()));
        }
        if let Some(cause_type) = self.error_cause_type.as_deref().filter(|s| !s.is_empty()) {
            out.push((KEY_CAUSE_TYPE, cause_type.to_owned()));
        }
        out
    }
}

/// An error that offers structured fields for logging (tracing contract section 9 rule 7).
///
/// Implementations must only expose safe metadata (codes, kinds, origins, scrubbed causes) and
/// never include caller-supplied details, request bodies, or secrets.
pub trait Fielder {
    /// Returns the structured log fields for this error.
    fn error_fields(&self) -> ErrorFields;
}

impl Fielder for ErrorFields {
    fn error_fields(&self) -> ErrorFields {
        self.clone()
    }
}

impl Fielder for dyn ServiceError + '_ {
    fn error_fields(&self) -> ErrorFields {
        from_service_error(self)
    }
}

/// An error that tracks whether the framework already logged it at `ERROR` (tracing contract
/// section 9 rule 8).
pub trait Reported {
    /// Returns `true` when this failure has already been logged at `ERROR`.
    fn is_reported(&self) -> bool;
}

impl Reported for ErrorFields {
    fn is_reported(&self) -> bool {
        self.reported
    }
}

impl Reported for dyn ServiceError + '_ {
    fn is_reported(&self) -> bool {
        self.reported()
    }
}

/// Type-erased reported error wrapper carrying a boxed error so `.source()` chain inspection can
/// detect single-report status across `&dyn Error` boundaries.
#[derive(Debug)]
pub struct ReportedBox {
    inner: Box<dyn Error + Send + Sync + 'static>,
    reported: bool,
}

impl ReportedBox {
    /// Boxes any `Error + Send + Sync + 'static` into a [`ReportedBox`] marked as reported so
    /// [`is_reported_error`] detects it even through `&dyn Error` chains.
    #[must_use]
    pub fn boxed(err: impl Error + Send + Sync + 'static) -> Self {
        Self {
            inner: Box::new(err),
            reported: true,
        }
    }

    /// Boxes any `Error + Send + Sync + 'static` without marking it reported.
    #[must_use]
    pub fn unreported(err: impl Error + Send + Sync + 'static) -> Self {
        Self {
            inner: Box::new(err),
            reported: false,
        }
    }

    /// Sets the reported flag explicitly.
    #[must_use]
    pub fn with_reported(mut self, reported: bool) -> Self {
        self.reported = reported;
        self
    }

    /// Marks the boxed error as already reported.
    pub fn mark_reported(&mut self) {
        self.reported = true;
    }

    /// Returns `true` when already reported.
    #[must_use]
    pub fn is_reported(&self) -> bool {
        self.reported
    }

    /// Borrows the wrapped dynamic error.
    #[must_use]
    pub fn inner(&self) -> &(dyn Error + Send + Sync + 'static) {
        self.inner.as_ref()
    }
}

impl fmt::Display for ReportedBox {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.inner.fmt(f)
    }
}

impl Error for ReportedBox {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        self.inner.source()
    }
}

impl Reported for ReportedBox {
    fn is_reported(&self) -> bool {
        self.reported
    }
}

/// Wraps an error with a single-report flag (tracing contract section 9 rule 8) so an outer
/// boundary skips duplicate `ERROR` logging when an inner boundary already logged it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReportedError<E> {
    inner: E,
    reported: bool,
}

impl<E> ReportedError<E> {
    /// Wraps `inner` and marks it as already reported (`reported = true`).
    #[must_use]
    pub fn new(inner: E) -> Self {
        Self {
            inner,
            reported: true,
        }
    }

    /// Wraps `inner` without marking it reported (`reported = false`).
    #[must_use]
    pub fn unreported(inner: E) -> Self {
        Self {
            inner,
            reported: false,
        }
    }

    /// Sets the reported flag explicitly.
    #[must_use]
    pub fn with_reported(mut self, reported: bool) -> Self {
        self.reported = reported;
        self
    }

    /// Marks the wrapped error as reported.
    pub fn mark_reported(&mut self) {
        self.reported = true;
    }

    /// Returns `true` when already reported.
    #[must_use]
    pub fn is_reported(&self) -> bool {
        self.reported
    }

    /// Alias for [`ReportedError::is_reported`].
    #[must_use]
    pub fn reported(&self) -> bool {
        self.reported
    }

    /// Borrows the wrapped error.
    #[must_use]
    pub fn inner(&self) -> &E {
        &self.inner
    }

    /// Unwraps and returns the inner error.
    #[must_use]
    pub fn into_inner(self) -> E {
        self.inner
    }
}

impl<E: fmt::Display> fmt::Display for ReportedError<E> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.inner.fmt(f)
    }
}

impl<E: Error + 'static> Error for ReportedError<E> {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        self.inner.source()
    }
}

impl<E> Reported for ReportedError<E> {
    fn is_reported(&self) -> bool {
        self.reported
    }
}

impl<E: Fielder> Fielder for ReportedError<E> {
    fn error_fields(&self) -> ErrorFields {
        let mut fields = self.inner.error_fields();
        fields.reported = fields.reported || self.reported;
        fields
    }
}

impl<E: ServiceError> ServiceError for ReportedError<E> {
    fn http_status(&self) -> u16 {
        self.inner.http_status()
    }

    fn code(&self) -> &str {
        self.inner.code()
    }

    fn message(&self) -> &str {
        self.inner.message()
    }

    fn details(&self) -> &BTreeMap<String, String> {
        self.inner.details()
    }

    fn error_kind(&self) -> Option<&str> {
        self.inner.error_kind()
    }

    fn error_type(&self) -> &'static str {
        self.inner.error_type()
    }

    fn origin(&self) -> Option<ErrorOrigin> {
        self.inner.origin()
    }

    fn error_cause(&self) -> Option<&(dyn Error + 'static)> {
        self.inner.error_cause()
    }

    fn reported(&self) -> bool {
        self.reported || self.inner.reported()
    }

    fn mark_reported(&mut self) {
        self.reported = true;
        self.inner.mark_reported();
    }
}

/// Builds [`ErrorFields`] from any [`ServiceError`] (tracing contract section 9 rule 7).
///
/// Caller-facing details are never included in the returned fields.
#[must_use]
pub fn from_service_error<E: ServiceError + ?Sized>(err: &E) -> ErrorFields {
    let mut fields = ErrorFields::new(err.message(), err.error_type())
        .with_code(err.code())
        .with_reported(err.reported());
    if let Some(kind) = err.error_kind() {
        fields = fields.with_kind(kind);
    }
    if let Some(origin) = err.origin() {
        fields = fields.with_origin(origin);
    }
    if let Some(cause) = err.error_cause() {
        fields = fields.with_cause(cause);
    }
    fields
}

/// Builds [`ErrorFields`] from a concrete [`Error`], walking `.source()` to build the full
/// scrubbed chain text and extract the root cause and cause type.
#[must_use]
pub fn from_error<E: Error + 'static>(err: &E) -> ErrorFields {
    let type_name = clean_error_type(any::type_name::<E>());
    build_fields_from_error(err, type_name)
}

/// Builds [`ErrorFields`] from a dynamic [`Error`] reference, walking `.source()` to extract the
/// full scrubbed chain text, root cause, cause type, and single-report status.
#[must_use]
pub fn fields_for_error(err: &(dyn Error + 'static)) -> ErrorFields {
    let type_name = if err.downcast_ref::<ReportedBox>().is_some() {
        "ReportedBox".to_owned()
    } else {
        "std::error::Error".to_owned()
    };
    build_fields_from_error(err, type_name)
}

/// Returns `true` if `err` or any error in its `.source()` chain is a [`ReportedBox`] marked as
/// already reported.
#[must_use]
pub fn is_reported_error(err: &(dyn Error + 'static)) -> bool {
    let mut current: Option<&(dyn Error + 'static)> = Some(err);
    let mut depth = 0;
    while let Some(e) = current
        && depth < MAX_CAUSE_DEPTH
    {
        if let Some(r) = e.downcast_ref::<ReportedBox>()
            && r.is_reported()
        {
            return true;
        }
        current = e.source();
        depth += 1;
    }
    false
}

/// Returns ordered `(key, value)` log attributes for `fields`.
#[must_use]
pub fn attrs(fields: &ErrorFields) -> Vec<(&'static str, String)> {
    fields.attrs()
}

/// Convenience helper returning ordered log attributes for any dynamic [`Error`].
#[must_use]
pub fn attrs_for_error(err: &(dyn Error + 'static)) -> Vec<(&'static str, String)> {
    fields_for_error(err).attrs()
}

/// Convenience helper returning ordered log attributes for any [`ServiceError`].
#[must_use]
pub fn attrs_for_service_error<E: ServiceError + ?Sized>(err: &E) -> Vec<(&'static str, String)> {
    from_service_error(err).attrs()
}

/// Emits a structured `tracing::error!` event carrying `fields` and optional [`Context`] metadata.
///
/// Returns `false` without emitting when `fields.is_reported()` is `true` (single-report
/// deduplication, tracing contract section 9 rule 8).
pub fn log_error(message: &str, fields: &ErrorFields, ctx: Option<&Context>) -> bool {
    if fields.is_reported() {
        return false;
    }
    let origin_text = fields
        .origin
        .filter(|o| !o.is_empty())
        .map(|o| o.to_string());
    tracing::error!(
        error = %fields.error,
        error_type = %fields.error_type,
        error_code = fields.error_code.as_deref(),
        error_kind = fields.error_kind.as_deref(),
        error_origin = origin_text.as_deref(),
        error_cause = fields.error_cause.as_deref(),
        error_cause_type = fields.error_cause_type.as_deref(),
        client = ctx.map(|c| c.client().as_str()),
        correlation_id = ctx.map(|c| c.correlation().as_str()),
        principal = ctx.and_then(|c| c.principal().map(PrincipalId::as_str)),
        principal_kind = ctx.and_then(|c| c.principal_kind().map(PrincipalKind::as_str)),
        application = ctx.and_then(|c| c.application().map(ApplicationCode::as_str)),
        causation_id = ctx.and_then(|c| c.causation().map(CausationId::as_str)),
        execution_id = ctx.and_then(|c| c.execution().map(ExecutionId::as_str)),
        "{message}",
    );
    true
}

/// Emits a structured `tracing::warn!` event carrying `fields` and optional [`Context`] metadata.
///
/// Returns `false` without emitting when `fields.is_reported()` is `true`.
pub fn log_warn(message: &str, fields: &ErrorFields, ctx: Option<&Context>) -> bool {
    if fields.is_reported() {
        return false;
    }
    let origin_text = fields
        .origin
        .filter(|o| !o.is_empty())
        .map(|o| o.to_string());
    tracing::warn!(
        error = %fields.error,
        error_type = %fields.error_type,
        error_code = fields.error_code.as_deref(),
        error_kind = fields.error_kind.as_deref(),
        error_origin = origin_text.as_deref(),
        error_cause = fields.error_cause.as_deref(),
        error_cause_type = fields.error_cause_type.as_deref(),
        client = ctx.map(|c| c.client().as_str()),
        correlation_id = ctx.map(|c| c.correlation().as_str()),
        principal = ctx.and_then(|c| c.principal().map(PrincipalId::as_str)),
        principal_kind = ctx.and_then(|c| c.principal_kind().map(PrincipalKind::as_str)),
        application = ctx.and_then(|c| c.application().map(ApplicationCode::as_str)),
        causation_id = ctx.and_then(|c| c.causation().map(CausationId::as_str)),
        execution_id = ctx.and_then(|c| c.execution().map(ExecutionId::as_str)),
        "{message}",
    );
    true
}

/// Logs a [`ServiceError`] at `ERROR` unless it has already been reported.
pub fn log_service_error<E: ServiceError + ?Sized>(
    message: &str,
    err: &E,
    ctx: Option<&Context>,
) -> bool {
    if err.reported() {
        return false;
    }
    let fields = from_service_error(err);
    log_error(message, &fields, ctx)
}

/// Logs a dynamic [`Error`] at `ERROR` unless it or a cause is marked as already reported.
pub fn log_dyn_error(message: &str, err: &(dyn Error + 'static), ctx: Option<&Context>) -> bool {
    let fields = fields_for_error(err);
    log_error(message, &fields, ctx)
}

/// Scrubs sensitive data from error text without corrupting normal prose:
///
/// - Collapses `\r` and `\n` to single spaces to avoid log-line injection.
/// - Strips userinfo, query strings, and fragments from embedded URLs (including opaque schemes
///   like `jdbc:postgresql://...`).
/// - Redacts `Bearer <token>` and `Basic <token>` authorization values.
/// - Redacts inline `<sensitive_key>=<value>` assignments (passwords, secrets, tokens, API keys,
///   credentials).
#[must_use]
pub fn scrub_text(text: &str) -> String {
    let single_line = collapse_newlines(text);
    let urls_scrubbed = scrub_urls(&single_line);
    let auth_scrubbed = scrub_auth_schemes(&urls_scrubbed);
    scrub_key_values(&auth_scrubbed)
}

/// Truncates `text` to at most `max_chars` Unicode scalar values, appending `"..."` when
/// shortened.
#[must_use]
pub fn truncate_text(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut chars = text.chars();
    let mut prefix = String::new();
    let keep = max_chars.saturating_sub(3);
    for (idx, ch) in chars.by_ref().enumerate() {
        if idx < max_chars {
            prefix.push(ch);
        } else {
            // Exceeded `max_chars`; trim to `keep` chars and append "...".
            let truncated: String = prefix.chars().take(keep).collect();
            if max_chars <= 3 {
                return ".".repeat(max_chars);
            }
            return format!("{truncated}...");
        }
    }
    prefix
}

fn scrub_and_truncate(text: &str) -> String {
    truncate_text(&scrub_text(text), MAX_TEXT_LEN)
}

fn build_fields_from_error(err: &(dyn Error + 'static), error_type: String) -> ErrorFields {
    let full_text = collect_error_chain_text(err);
    let reported = is_reported_error(err);
    let mut fields = ErrorFields::new(&full_text, error_type).with_reported(reported);

    if let Some(root) = deepest_source(err) {
        let root_text = scrub_and_truncate(&root.to_string());
        let root_type = error_variant_type(root);
        fields.error_cause = Some(root_text);
        fields.error_cause_type = Some(root_type);
    }
    fields
}

fn collect_error_chain_text(err: &(dyn Error + 'static)) -> String {
    let mut out = String::new();
    let mut current: Option<&(dyn Error + 'static)> = Some(err);
    let mut depth = 0;
    while let Some(e) = current
        && depth < MAX_CAUSE_DEPTH
    {
        let part = e.to_string();
        let trimmed = part.trim();
        if !trimmed.is_empty() && !out.contains(trimmed) {
            if !out.is_empty() {
                out.push_str(": ");
            }
            out.push_str(trimmed);
        }
        current = e.source();
        depth += 1;
    }
    out
}

fn deepest_source<'a>(err: &'a (dyn Error + 'static)) -> Option<&'a (dyn Error + 'static)> {
    let mut current = err.source()?;
    let mut depth = 1;
    while let Some(next) = current.source()
        && depth < MAX_CAUSE_DEPTH
    {
        current = next;
        depth += 1;
    }
    Some(current)
}

fn extract_cause_summary(cause: &(dyn Error + 'static)) -> (String, String) {
    let text = scrub_and_truncate(&collect_error_chain_text(cause));
    let ty = error_variant_type(deepest_source(cause).unwrap_or(cause));
    (text, ty)
}

fn error_variant_type(err: &(dyn Error + 'static)) -> String {
    if let Some(io_err) = err.downcast_ref::<io::Error>() {
        return format!("std::io::Error({:?})", io_err.kind());
    }
    if err.downcast_ref::<fmt::Error>().is_some() {
        return "std::fmt::Error".to_owned();
    }
    if err.downcast_ref::<ReportedBox>().is_some() {
        return "ReportedBox".to_owned();
    }
    "std::error::Error".to_owned()
}

fn clean_error_type(raw: &'static str) -> String {
    if raw.starts_with("dyn ") {
        return "std::error::Error".to_owned();
    }
    if let Some(inner) = raw
        .strip_prefix("seroni_core::errlog::ReportedError<")
        .and_then(|s| s.strip_suffix('>'))
    {
        return inner.to_owned();
    }
    raw.to_owned()
}

fn collapse_newlines(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut prev_newline = false;
    for ch in text.chars() {
        if ch == '\r' || ch == '\n' {
            if !prev_newline {
                out.push(' ');
                prev_newline = true;
            }
        } else {
            out.push(ch);
            prev_newline = false;
        }
    }
    out
}

fn is_scheme_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.' | b':')
}

fn is_url_terminator(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '\'' | '"' | '<' | '>' | '(' | ')' | '[' | ']' | '{' | '}'
        )
}

fn is_trailing_prose_punct(ch: char) -> bool {
    matches!(ch, ':' | ',' | ';' | '.')
}

fn scrub_urls(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;

    while let Some(rel) = text[cursor..].find("://") {
        let sep = cursor + rel;
        let bytes = text.as_bytes();
        let mut start = sep;
        while start > cursor && is_scheme_char(bytes[start - 1]) {
            start -= 1;
        }
        // Require at least one ASCII alphabetic character at the start of the scheme.
        if start == sep || !bytes[start].is_ascii_alphabetic() {
            out.push_str(&text[cursor..sep + 3]);
            cursor = sep + 3;
            continue;
        }

        // Scan forward until a URL terminator.
        let mut end = sep + 3;
        for (offset, ch) in text[sep + 3..].char_indices() {
            if is_url_terminator(ch) {
                end = sep + 3 + offset;
                break;
            }
            end = sep + 3 + offset + ch.len_utf8();
        }

        // Preserve trailing prose punctuation (e.g. "https://u:p@host?k=v: refused").
        let mut url_end = end;
        while url_end > sep + 3 {
            let Some(last) = text[..url_end].chars().next_back() else {
                break;
            };
            if is_trailing_prose_punct(last) {
                url_end -= last.len_utf8();
            } else {
                break;
            }
        }

        out.push_str(&text[cursor..start]);
        out.push_str(&strip_url(&text[start..url_end]));
        out.push_str(&text[url_end..end]);
        cursor = end;
    }

    out.push_str(&text[cursor..]);
    out
}

fn scrub_auth_schemes(text: &str) -> String {
    let mut result = scrub_bearer_like(text, "Bearer ");
    result = scrub_bearer_like(&result, "Basic ");
    result
}

fn scrub_bearer_like(text: &str, scheme_prefix: &str) -> String {
    let lower_text = text.to_ascii_lowercase();
    let lower_prefix = scheme_prefix.to_ascii_lowercase();
    let prefix_len = scheme_prefix.len();

    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;

    while let Some(rel) = lower_text[cursor..].find(&lower_prefix) {
        let pos = cursor + rel;
        // Require a word boundary before the scheme name.
        if pos > 0 {
            let prev = text.as_bytes()[pos - 1];
            if prev.is_ascii_alphanumeric() || prev == b'_' {
                out.push_str(&text[cursor..pos + prefix_len]);
                cursor = pos + prefix_len;
                continue;
            }
        }

        let val_start = pos + prefix_len;
        let mut val_end = val_start;
        for (offset, ch) in text[val_start..].char_indices() {
            if ch.is_whitespace() || matches!(ch, '\'' | '"' | ',' | ';' | ')' | ']' | '}') {
                break;
            }
            val_end = val_start + offset + ch.len_utf8();
        }

        if val_end > val_start {
            out.push_str(&text[cursor..val_start]);
            out.push_str("[REDACTED]");
            cursor = val_end;
        } else {
            out.push_str(&text[cursor..val_start]);
            cursor = val_start;
        }
    }

    out.push_str(&text[cursor..]);
    out
}

fn is_sensitive_kv_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    const SENSITIVE_SUFFIXES: &[&str] = &[
        "password",
        "passwd",
        "passphrase",
        "secret",
        "token",
        "api_key",
        "api-key",
        "apikey",
        "access_key",
        "access-key",
        "private_key",
        "private-key",
        "signing_key",
        "signing-key",
        "credential",
        "authorization",
    ];
    SENSITIVE_SUFFIXES.iter().any(|s| lower.ends_with(s))
}

fn is_key_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')
}

fn scrub_key_values(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut cursor = 0;

    while let Some(rel) = text[cursor..].find('=') {
        let eq = cursor + rel;
        let mut key_start = eq;
        while key_start > cursor && is_key_char(bytes[key_start - 1]) {
            key_start -= 1;
        }
        let key = &text[key_start..eq];
        if !key.is_empty() && is_sensitive_kv_key(key) {
            let val_start = eq + 1;
            let mut val_end = val_start;
            for (offset, ch) in text[val_start..].char_indices() {
                if ch.is_whitespace()
                    || matches!(ch, '&' | ';' | ',' | '\'' | '"' | ')' | ']' | '}')
                {
                    break;
                }
                val_end = val_start + offset + ch.len_utf8();
            }
            if val_end > val_start {
                out.push_str(&text[cursor..val_start]);
                out.push_str("[REDACTED]");
                cursor = val_end;
                continue;
            }
        }
        out.push_str(&text[cursor..=eq]);
        cursor = eq + 1;
    }

    out.push_str(&text[cursor..]);
    out
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::io;

    use super::*;
    use crate::context::ClientId;

    #[derive(Debug)]
    struct LeafError(&'static str);

    impl fmt::Display for LeafError {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str(self.0)
        }
    }

    impl Error for LeafError {}

    #[derive(Debug)]
    struct WrapperError {
        msg: &'static str,
        source: Box<dyn Error + Send + Sync + 'static>,
    }

    impl fmt::Display for WrapperError {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str(self.msg)
        }
    }

    impl Error for WrapperError {
        fn source(&self) -> Option<&(dyn Error + 'static)> {
            Some(self.source.as_ref())
        }
    }

    #[derive(Debug)]
    struct SampleServiceError {
        status: u16,
        code: String,
        kind: Option<String>,
        message: String,
        details: BTreeMap<String, String>,
        origin: Option<ErrorOrigin>,
        cause: Option<Box<dyn Error + Send + Sync + 'static>>,
        reported: bool,
    }

    impl ServiceError for SampleServiceError {
        fn http_status(&self) -> u16 {
            self.status
        }
        fn code(&self) -> &str {
            &self.code
        }
        fn message(&self) -> &str {
            &self.message
        }
        fn details(&self) -> &BTreeMap<String, String> {
            &self.details
        }
        fn error_kind(&self) -> Option<&str> {
            self.kind.as_deref()
        }
        fn origin(&self) -> Option<ErrorOrigin> {
            self.origin
        }
        fn error_cause(&self) -> Option<&(dyn Error + 'static)> {
            self.cause.as_deref().map(|e| e as &(dyn Error + 'static))
        }
        fn reported(&self) -> bool {
            self.reported
        }
        fn mark_reported(&mut self) {
            self.reported = true;
        }
    }

    #[track_caller]
    fn make_origin_helper() -> ErrorOrigin {
        ErrorOrigin::here()
    }

    #[test]
    fn error_origin_captures_caller_file_and_line() {
        let here = ErrorOrigin::here();
        let expected_line = line!() - 1;
        assert_eq!(here.file_name(), "errlog.rs");
        assert_eq!(here.line, expected_line);
        assert_eq!(here.to_string(), format!("errlog.rs:{expected_line}"));

        let via_helper = make_origin_helper();
        let helper_call_line = line!() - 1;
        assert_eq!(via_helper.line, helper_call_line);
        assert_eq!(via_helper.file_name(), "errlog.rs");

        let windows_origin = ErrorOrigin::new(r"C:\work\crates\seroni-core\src\orders.rs", 88);
        assert_eq!(windows_origin.file_name(), "orders.rs");
        assert_eq!(windows_origin.to_string(), "orders.rs:88");
    }

    #[test]
    fn service_error_fields_include_code_kind_origin_and_cause_without_details() {
        let mut details = BTreeMap::new();
        details.insert("email".to_owned(), "alice@example.test".to_owned());
        let origin = ErrorOrigin::here();
        let err = SampleServiceError {
            status: 500,
            code: "PERSIST_FAILED".to_owned(),
            kind: Some("internal".to_owned()),
            message: "The operation could not be completed (PERSIST_FAILED).".to_owned(),
            details,
            origin: Some(origin),
            cause: Some(Box::new(io::Error::new(
                io::ErrorKind::ConnectionRefused,
                "connect postgres://admin:s3cr3t@db.local:5432/app?sslmode=require: refused",
            ))),
            reported: false,
        };

        let fields = from_service_error(&err);
        assert_eq!(
            fields.error,
            "The operation could not be completed (PERSIST_FAILED)."
        );
        assert!(fields.error_type.ends_with("SampleServiceError"));
        assert_eq!(fields.error_code.as_deref(), Some("PERSIST_FAILED"));
        assert_eq!(fields.error_kind.as_deref(), Some("internal"));
        assert_eq!(fields.origin, Some(origin));
        assert_eq!(
            fields.error_cause.as_deref(),
            Some("connect postgres://db.local:5432/app: refused")
        );
        assert_eq!(
            fields.error_cause_type.as_deref(),
            Some("std::io::Error(ConnectionRefused)")
        );
        assert!(!fields.is_reported());

        let pairs = attrs(&fields);
        assert!(pairs.iter().all(|(_, v)| !v.contains("alice@example.test")));
        assert!(pairs.iter().all(|(_, v)| !v.contains("s3cr3t")));
        assert_eq!(pairs[0].0, KEY_ERROR);
        assert_eq!(pairs[1].0, KEY_TYPE);
        assert!(
            pairs
                .iter()
                .any(|(k, v)| *k == KEY_CODE && v == "PERSIST_FAILED")
        );
        assert!(pairs.iter().any(|(k, v)| *k == KEY_KIND && v == "internal"));
        assert!(
            pairs
                .iter()
                .any(|(k, v)| *k == KEY_ORIGIN && v == &origin.to_string())
        );
        assert!(pairs.iter().any(|(k, _)| *k == KEY_CAUSE));
        assert!(pairs.iter().any(|(k, _)| *k == KEY_CAUSE_TYPE));
    }

    #[test]
    fn fields_for_error_walks_source_chain_and_extracts_root_cause() {
        let leaf = io::Error::new(io::ErrorKind::TimedOut, "upstream timed out");
        let mid = WrapperError {
            msg: "reading order 7",
            source: Box::new(leaf),
        };
        let top = WrapperError {
            msg: "cancel order failed",
            source: Box::new(mid),
        };

        let fields = from_error(&top);
        assert_eq!(
            fields.error,
            "cancel order failed: reading order 7: upstream timed out"
        );
        assert!(fields.error_type.ends_with("WrapperError"));
        assert_eq!(fields.error_cause.as_deref(), Some("upstream timed out"));
        assert_eq!(
            fields.error_cause_type.as_deref(),
            Some("std::io::Error(TimedOut)")
        );

        let dyn_fields = fields_for_error(&top);
        assert_eq!(dyn_fields.error, fields.error);
        assert_eq!(dyn_fields.error_cause, fields.error_cause);
        assert_eq!(dyn_fields.error_cause_type, fields.error_cause_type);
    }

    #[test]
    fn scrubbing_removes_url_credentials_queries_bearer_basic_and_secret_kvs() {
        let raw = "failed calling https://alice:pw999@api.example.test:8443/v1?token=abc#frag: \
                   Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig \
                   and Basic dXNlcjpwYXNz \
                   with api_key=sk_live_12345, client_secret=topsecret&ok=yes\nnext line";
        let scrubbed = scrub_text(raw);
        assert!(!scrubbed.contains("pw999"));
        assert!(!scrubbed.contains("token=abc"));
        assert!(!scrubbed.contains("#frag"));
        assert!(!scrubbed.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(!scrubbed.contains("dXNlcjpwYXNz"));
        assert!(!scrubbed.contains("sk_live_12345"));
        assert!(!scrubbed.contains("topsecret"));
        assert!(!scrubbed.contains('\n'));
        assert!(scrubbed.contains("https://api.example.test:8443/v1:"));
        assert!(scrubbed.contains("Bearer [REDACTED]"));
        assert!(scrubbed.contains("Basic [REDACTED]"));
        assert!(scrubbed.contains("api_key=[REDACTED]"));
        assert!(scrubbed.contains("client_secret=[REDACTED]"));
        assert!(scrubbed.contains("ok=yes"));
    }

    #[test]
    fn truncation_respects_unicode_boundaries() {
        let text = "é".repeat(50);
        let cut = truncate_text(&text, 10);
        assert_eq!(cut.chars().count(), 10);
        assert!(cut.ends_with("..."));
        assert_eq!(truncate_text("short", 10), "short");
    }

    #[test]
    fn reported_deduplicates_logging_across_boundaries() {
        let mut err = SampleServiceError {
            status: 500,
            code: "INTERNAL".to_owned(),
            kind: Some("internal".to_owned()),
            message: "internal error".to_owned(),
            details: BTreeMap::new(),
            origin: Some(ErrorOrigin::here()),
            cause: None,
            reported: false,
        };
        let ctx = Context::new(ClientId::new("acme").unwrap());
        assert!(log_service_error("first boundary", &err, Some(&ctx)));
        err.mark_reported();
        assert!(err.is_reported());
        assert!(!log_service_error("outer boundary", &err, Some(&ctx)));

        // Wrapping in ReportedError<E> also suppresses duplicate logs.
        let wrapped = SampleServiceError {
            status: 500,
            code: "INTERNAL".to_owned(),
            kind: None,
            message: "boom".to_owned(),
            details: BTreeMap::new(),
            origin: None,
            cause: None,
            reported: false,
        }
        .with_reported();
        assert!(wrapped.reported());
        assert!(!log_service_error("outer", &wrapped, None));

        // Boxed ReportedError propagates through std::error::Error::source() chains.
        let inner_reported = ReportedBox::boxed(LeafError("db went away"));
        let outer = WrapperError {
            msg: "loading order",
            source: Box::new(inner_reported),
        };
        assert!(is_reported_error(&outer));
        assert!(!log_dyn_error("outer dyn", &outer, Some(&ctx)));
        assert!(!log_warn("warn skipped", &fields_for_error(&outer), None));
    }
}
