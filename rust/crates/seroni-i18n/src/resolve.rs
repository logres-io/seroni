//! Per-request locale resolution (`docs/contracts/i18n.md` section 3).

use std::sync::Arc;

use http::HeaderMap;
use http::header::ACCEPT_LANGUAGE;

use crate::{Bundle, DEFAULT_LOCALE, Localizer, kit, language, normalize_tag};

/// Configuration for [`LocaleResolver`].
#[derive(Clone, Debug)]
pub struct LocaleConfig {
    /// Supported BCP-47 tags; `"en"` is always appended if absent.
    pub supported: Vec<String>,
    /// Message bundle layered over the kit's catalogs; defaults to [`kit()`].
    pub bundle: Option<Arc<Bundle>>,
}

impl Default for LocaleConfig {
    fn default() -> Self {
        Self {
            supported: vec![DEFAULT_LOCALE.to_owned()],
            bundle: None,
        }
    }
}

/// Resolves the request's locale in precedence order:
/// 1. User preference
/// 2. Tenant default
/// 3. `Accept-Language` header ordered by quality factor
/// 4. `"en"`
#[derive(Debug, Clone)]
pub struct LocaleResolver {
    supported: Vec<String>,
    bundle: Arc<Bundle>,
}

impl LocaleResolver {
    /// Builds a resolver from `config`.
    #[must_use]
    pub fn new(config: LocaleConfig) -> Self {
        let mut supported = Vec::new();
        for tag in config.supported {
            let norm = normalize_tag(&tag);
            if !norm.is_empty() && !supported.contains(&norm) {
                supported.push(norm);
            }
        }
        if !supported.iter().any(|s| s == DEFAULT_LOCALE) {
            supported.push(DEFAULT_LOCALE.to_owned());
        }
        let bundle = config.bundle.unwrap_or_else(|| Arc::new(kit().clone()));
        Self { supported, bundle }
    }

    /// Returns the canonical supported tags this resolver can yield.
    #[must_use]
    pub fn supported(&self) -> &[String] {
        &self.supported
    }

    /// Returns the configured message bundle.
    #[must_use]
    pub fn bundle(&self) -> &Arc<Bundle> {
        &self.bundle
    }

    /// Matches a candidate tag against `supported` (exact canonical tag first, then first supported
    /// tag sharing the same primary language subtag).
    #[must_use]
    pub fn match_tag(&self, candidate: &str) -> Option<&str> {
        let tag = normalize_tag(candidate);
        if tag.is_empty() {
            return None;
        }
        if let Some(exact) = self.supported.iter().find(|s| s.as_str() == tag) {
            return Some(exact.as_str());
        }
        let lang = language(&tag);
        self.supported
            .iter()
            .find(|s| language(s) == lang)
            .map(String::as_str)
    }

    /// Resolves the locale given optional user preference, tenant default, and `Accept-Language` header.
    #[must_use]
    pub fn resolve(
        &self,
        user: Option<&str>,
        tenant: Option<&str>,
        accept_language: Option<&str>,
    ) -> String {
        if let Some(u) = user
            && let Some(m) = self.match_tag(u)
        {
            return m.to_owned();
        }
        if let Some(t) = tenant
            && let Some(m) = self.match_tag(t)
        {
            return m.to_owned();
        }
        if let Some(hdr) = accept_language {
            for candidate in parse_accept_language(hdr) {
                if let Some(m) = self.match_tag(&candidate) {
                    return m.to_owned();
                }
            }
        }
        DEFAULT_LOCALE.to_owned()
    }

    /// Resolves a [`Localizer`] from HTTP headers plus optional user/tenant preferences.
    #[must_use]
    pub fn resolve_localizer(
        &self,
        user: Option<&str>,
        tenant: Option<&str>,
        headers: &HeaderMap,
    ) -> Localizer {
        let accept = headers.get(ACCEPT_LANGUAGE).and_then(|v| v.to_str().ok());
        let locale = self.resolve(user, tenant, accept);
        Localizer::new(&locale, Arc::clone(&self.bundle))
    }
}

/// An RFC 9110 qvalue: `0` with up to three decimals, or `1` with up to three zeros. Anything else
/// (`nan`, hex, an exponent, a sign, more digits, an empty value) is not a quality.
fn parse_qvalue(v: &str) -> Option<f64> {
    let (int, frac) = match v.split_once('.') {
        Some((i, f)) => (i, f),
        None => (v, ""),
    };
    let ok = (int == "0" && frac.bytes().all(|b| b.is_ascii_digit())
        || int == "1" && frac.bytes().all(|b| b == b'0'))
        && frac.len() <= 3;
    if ok { v.parse().ok() } else { None }
}

/// Parses an HTTP `Accept-Language` header into canonical tags sorted by quality descending
/// (preserving original order on ties; ignoring `q=0`, `*`, and malformed tags).
#[must_use]
pub fn parse_accept_language(header: &str) -> Vec<String> {
    struct Entry {
        tag: String,
        q: f64,
    }
    let mut entries = Vec::new();
    for part in header.split(',') {
        let part = part.trim();
        let (raw_tag, params) = match part.split_once(';') {
            Some((t, p)) => (t.trim(), p),
            None => (part, ""),
        };
        if raw_tag.is_empty() || raw_tag == "*" {
            continue;
        }
        let mut q = 1.0_f64;
        for param in params.split(';') {
            if let Some((k, v)) = param.trim().split_once('=')
                && k.trim().eq_ignore_ascii_case("q")
            {
                q = parse_qvalue(v.trim()).unwrap_or(-1.0);
            }
        }
        let norm = normalize_tag(raw_tag);
        if norm.is_empty() || q <= 0.0 {
            continue;
        }
        entries.push(Entry { tag: norm, q });
    }
    entries.sort_by(|a, b| b.q.total_cmp(&a.q));
    entries.into_iter().map(|e| e.tag).collect()
}
